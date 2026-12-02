import { Inject, Injectable } from '@nestjs/common';
import { type CaseFiling as FilingRow } from '../../../prisma/generated';
import {
  type CaseChanges,
  type CaseFilingAggregate,
  type CaseFilingRecord,
  type CaseFilingRepository,
  type RecoveryCaseRecord,
  type SaveOutcome,
} from '../../application/cases/ports';
import { type Holder, type PersonalData } from '../../application/ports';
import { filingNumber } from '../../domain/filing';
import { PrismaService } from '../prisma/prisma.service';
import { UuidV7Generator } from '../system/system';
import { CASE_PERSONAL_DATA, insertCase } from './prisma-cases.repository';
import {
  CASE_INCLUDE,
  caseColumns,
  caseOf,
  insertDocuments,
  isUniqueViolation,
  type Tx,
  writeChanges,
} from './prisma-case-rows';

/** Version lue périmée : annule la transaction en cours. */
class StaleFiling extends Error {}

/** Colonnes du dépôt (création et mise à jour). */
function filingColumns(filing: CaseFilingRecord) {
  return {
    number: filing.number,
    creditorType: filing.creditor.type,
    creditorId: filing.creditor.id,
    createdByUserId: filing.createdBy,
    source: filing.source,
    importId: filing.importId,
    idempotencyKey: filing.idempotencyKey,
    mandateDocumentId: filing.mandate?.documentId ?? null,
    mandateSignatureId: filing.mandate?.signatureRequestId ?? null,
    mandateSignedAt: filing.mandate?.signedAt ?? null,
    feeTotal: filing.fee.total,
    feeDebitAttemptedAt: filing.fee.debitAttemptedAt,
    feePaidAt: filing.fee.paidAt,
    feeDebitReference: filing.fee.debitTransactionId,
    updatedAt: filing.updatedAt,
  };
}

function filingOf(row: FilingRow): CaseFilingRecord {
  return {
    id: row.id,
    number: row.number,
    creditor: { type: row.creditorType, id: row.creditorId },
    createdBy: row.createdByUserId,
    source: row.source as CaseFilingRecord['source'],
    importId: row.importId,
    idempotencyKey: row.idempotencyKey,
    mandate: row.mandateDocumentId
      ? {
          documentId: row.mandateDocumentId,
          signatureRequestId: row.mandateSignatureId,
          signedAt: row.mandateSignedAt,
        }
      : null,
    fee: {
      total: row.feeTotal,
      debitAttemptedAt: row.feeDebitAttemptedAt,
      paidAt: row.feePaidAt,
      debitTransactionId: row.feeDebitReference,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}

/**
 * Nouveau dépôt dans une transaction : numéro tiré de sa séquence (DG-000012). Partagé avec la
 * confirmation d'un import, qui crée ses dépôts avant leurs dossiers.
 */
export async function insertFiling(tx: Tx, filing: CaseFilingRecord): Promise<CaseFilingRecord> {
  const [row] = await tx.$queryRaw<{ value: number }[]>`
    SELECT nextval(pg_get_serial_sequence('case_filings', 'sequence'))::int AS value`;
  const sequence = Number(row!.value);
  const stored: CaseFilingRecord = { ...filing, number: filingNumber(sequence), version: 0 };
  await tx.caseFiling.create({
    data: { id: stored.id, sequence, ...filingColumns(stored), createdAt: stored.createdAt },
  });
  return stored;
}

/**
 * Dépôts groupés (ADR-060, complément du 2026-12-01) : le dépôt et ses dossiers s'écrivent dans une
 * seule transaction, chacun sous son verrou optimiste (versions lues), avec le journal de preuve, les
 * événements de l'outbox et, pour un événement reçu, l'inbox.
 */
@Injectable()
export class PrismaCaseFilingRepository implements CaseFilingRepository {
  private readonly ids = new UuidV7Generator();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CASE_PERSONAL_DATA) private readonly personal: PersonalData,
  ) {}

  private async aggregate(row: FilingRow | null): Promise<CaseFilingAggregate | null> {
    if (!row) return null;
    const cases = await this.prisma.recoveryCase.findMany({
      where: { filingId: row.id },
      include: CASE_INCLUDE,
      orderBy: { sequence: 'asc' },
    });
    return { filing: filingOf(row), cases: cases.map((item) => caseOf(item, this.personal)) };
  }

  async find(id: string): Promise<CaseFilingAggregate | null> {
    return this.aggregate(await this.prisma.caseFiling.findUnique({ where: { id } }));
  }

  async findByIdempotencyKey(creditor: Holder, key: string): Promise<CaseFilingAggregate | null> {
    return this.aggregate(
      await this.prisma.caseFiling.findUnique({
        where: {
          creditorType_creditorId_idempotencyKey: {
            creditorType: creditor.type,
            creditorId: creditor.id,
            idempotencyKey: key,
          },
        },
      }),
    );
  }

  async create(
    filing: CaseFilingRecord,
    cases: readonly { record: RecoveryCaseRecord; changes: CaseChanges }[],
  ): Promise<CaseFilingAggregate | 'duplicate'> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const existing = await tx.caseFiling.findFirst({
            where: {
              OR: [
                { id: filing.id },
                ...(filing.idempotencyKey
                  ? [
                      {
                        creditorType: filing.creditor.type,
                        creditorId: filing.creditor.id,
                        idempotencyKey: filing.idempotencyKey,
                      },
                    ]
                  : []),
              ],
            },
            select: { id: true },
          });
          if (existing) return 'duplicate' as const;
          const stored = await insertFiling(tx, filing);
          const created: RecoveryCaseRecord[] = [];
          for (const item of cases) {
            created.push(
              await insertCase(tx, { ...item.record, filingId: stored.id }, item.changes, this.personal, () =>
                this.ids.next(),
              ),
            );
          }
          return { filing: stored, cases: created };
        },
        { timeout: 60_000 },
      );
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate';
      throw error;
    }
  }

  async save(
    filing: CaseFilingRecord,
    cases: readonly { record: RecoveryCaseRecord; changes: CaseChanges }[],
    options: { inbox?: { eventId: string; consumer: string } } = {},
  ): Promise<SaveOutcome> {
    try {
      return await this.prisma.$transaction(
        async (tx): Promise<SaveOutcome> => {
          if (options.inbox) {
            const inserted = await tx.$executeRawUnsafe(
              'INSERT INTO processed_events (event_id, consumer, processed_at) VALUES ($1::uuid, $2, now()) ' +
                'ON CONFLICT DO NOTHING',
              options.inbox.eventId,
              options.inbox.consumer,
            );
            if (inserted === 0) return 'duplicate';
          }
          const updated = await tx.caseFiling.updateMany({
            where: { id: filing.id, version: filing.version },
            data: { ...filingColumns(filing), version: { increment: 1 } },
          });
          if (updated.count === 0) throw new StaleFiling();
          for (const { record, changes } of cases) {
            const saved = await tx.recoveryCase.updateMany({
              where: { id: record.id, version: record.version, filingId: filing.id },
              data: { ...caseColumns(record), version: { increment: 1 } },
            });
            if (saved.count === 0) throw new StaleFiling();
            await insertDocuments(tx, record);
            await writeChanges(tx, record.id, changes, () => this.ids.next());
          }
          return 'saved';
        },
        { timeout: 60_000 },
      );
    } catch (error) {
      if (error instanceof StaleFiling) return 'stale';
      throw error;
    }
  }

  async deleteIfEmpty(id: string): Promise<boolean> {
    const deleted = await this.prisma.$executeRaw`
      DELETE FROM case_filings f
      WHERE f.id = ${id}::uuid AND NOT EXISTS (SELECT 1 FROM recovery_cases c WHERE c.filing_id = f.id)`;
    return deleted > 0;
  }
}
