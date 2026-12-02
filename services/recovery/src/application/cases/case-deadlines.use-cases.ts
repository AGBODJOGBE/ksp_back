import { changeStatus } from '../../domain/case';
import { type FullSettings } from '../ports';
import { loadSettings } from '../settings.use-cases';
import { unwrap } from '../shared/errors';
import { rejectCase } from './admin-cases.use-cases';
import { CaseErrors } from './case-errors';
import { isRefusal, payCaseFee, payFilingFee } from './case-fees';
import { UUID } from './case-input';
import { creditorActor, evidenceEntry, SYSTEM } from './case-rules';
import { type CaseDeps } from './creditor-cases.use-cases';
import { noChanges, type RecoveryCaseRecord } from './ports';

const DAY_MS = 86_400_000;
/** Dossiers traités par étape et par passage ; le reste attend le passage suivant. */
const BATCH = 50;

export interface CaseDeadlinesReport {
  /** Brouillons et dossiers non payés supprimés (R-SD-04). */
  deleted: number;
  /** Paiements restés sans réponse de wallet, confirmés au rapprochement (dossier ou dépôt). */
  reconciled: number;
  /** Dossiers classés faute de complément (4.4). */
  closed: number;
  failed: number;
}

/**
 * Tâche des échéances des dossiers (ADR-060, point 17), délais lus dans les réglages :
 * 1. dossier non payé à l'issue du délai de paiement des frais (7 jours depuis sa création) :
 *    supprimé comme brouillon (R-SD-04) ; un paiement demandé sans réponse de wallet est d'abord
 *    rapproché par le même débit (même clé) : débité, le dossier part en examen ; refusé, il est
 *    supprimé. Les dossiers d'un dépôt groupé sont traités avec leur dépôt (débit unique rapproché,
 *    puis dossiers supprimés et dépôt vide supprimé) ;
 * 2. complément demandé sans réponse dans le délai (15 jours) : dossier classé (`rejected`, motif
 *    `incomplete`). Les frais d'étude du dossier restent acquis (jamais remboursés).
 * Plusieurs instances peuvent tourner : chaque écriture est conditionnée par la version du dossier,
 * chaque appel à wallet est idempotent. Une erreur sur un dossier n'arrête pas les suivants.
 */
export class WatchCaseDeadlinesUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(): Promise<CaseDeadlinesReport> {
    const now = this.deps.clock.now();
    const { settings } = await loadSettings(this.deps.settings);
    const report: CaseDeadlinesReport = { deleted: 0, reconciled: 0, closed: 0, failed: 0 };

    const unpaidBefore = new Date(now.getTime() - settings.feePaymentDays * DAY_MS);
    const filings = new Set<string>();
    for (const record of await this.deps.cases.listUnpaidCreatedBefore(unpaidBefore, BATCH)) {
      if (record.filingId) {
        filings.add(record.filingId);
        continue;
      }
      try {
        let current: RecoveryCaseRecord | null = record;
        if (current.status === 'awaiting_fee' && current.fee.debitAttemptedAt !== null) {
          if (await this.reconcile(current, settings)) {
            report.reconciled += 1;
            continue;
          }
          current = await this.deps.cases.find(record.id);
          if (!current || current.fee.paidAt) continue;
        }
        if (await this.deleteUnpaid(current, now)) report.deleted += 1;
      } catch {
        report.failed += 1;
      }
    }
    for (const filingId of filings) {
      try {
        await this.expireFiling(filingId, settings, now, report);
      } catch {
        report.failed += 1;
      }
    }

    const infoBefore = new Date(now.getTime() - settings.infoCompletionDays * DAY_MS);
    for (const record of await this.deps.cases.listInfoRequestedBefore(infoBefore, BATCH)) {
      try {
        await rejectCase(this.deps, record, {
          reason: 'incomplete',
          note: 'Complément non fourni dans le délai : dossier classé.',
          actor: SYSTEM,
          staff: null,
          assessmentKey: null,
        });
        report.closed += 1;
      } catch {
        report.failed += 1;
      }
    }
    return report;
  }

  private deleteUnpaid(record: RecoveryCaseRecord, now: Date): Promise<boolean> {
    return this.deps.cases.deleteUnpaid(record, {
      actorId: 'system',
      action: 'case.unpaid_deleted',
      entityType: 'recovery_case',
      entityId: record.id,
      at: now,
      details: {
        number: record.number,
        status: record.status,
        ...(record.filingId ? { filingId: record.filingId } : {}),
      },
    });
  }

  /**
   * Dépôt groupé non payé dans le délai : un débit resté sans réponse est d'abord rejoué avec la même
   * clé (débité : tous ses dossiers partent en examen) ; sinon ses dossiers non payés sont supprimés,
   * puis le dépôt devenu vide.
   */
  private async expireFiling(
    filingId: string,
    settings: FullSettings,
    now: Date,
    report: CaseDeadlinesReport,
  ): Promise<void> {
    const aggregate = await this.deps.filings.find(filingId);
    if (!aggregate || aggregate.filing.fee.paidAt) return;
    if (aggregate.filing.fee.debitAttemptedAt !== null) {
      try {
        await payFilingFee(this.deps, aggregate, settings, SYSTEM);
        report.reconciled += 1;
        return;
      } catch (error) {
        if (!isRefusal(error)) throw error;
      }
    }
    const latest = await this.deps.filings.find(filingId);
    if (!latest || latest.filing.fee.paidAt) return;
    for (const record of latest.cases) {
      if (record.fee.paidAt || (record.status !== 'draft' && record.status !== 'awaiting_fee')) continue;
      if (await this.deleteUnpaid(record, now)) report.deleted += 1;
    }
    await this.deps.filings.deleteIfEmpty(filingId);
  }

  /**
   * Paiement resté sans réponse : rejoué avec la même clé. Vrai si le dossier est payé et envoyé ;
   * faux si wallet refuse (aucun débit) ; une panne de wallet laisse le dossier au passage suivant.
   */
  private async reconcile(record: RecoveryCaseRecord, settings: FullSettings): Promise<boolean> {
    try {
      await payCaseFee(this.deps, record, settings, SYSTEM);
      return true;
    } catch (error) {
      if (isRefusal(error)) return false;
      throw error;
    }
  }
}

/** Abonnement de recovery à document : consommateur noté dans l'inbox. */
export const MANDATE_SIGNATURE_CONSUMER = 'recovery.document.signature.completed';

/**
 * Mandat signé (`document.signature.completed`, ADR-044) : le brouillon dont c'est le mandat en cours
 * passe « frais à payer », le PDF signé est joint au dossier et la signature entre au journal de
 * preuve. Idempotent (inbox dans la même transaction) ; une signature d'un autre modèle, d'un autre
 * service ou d'un mandat remplacé est ignorée.
 */
export class RecordMandateSignatureUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(input: {
    eventId: string;
    documentId: string;
    template: string;
    producerService: string;
    subjectType: string;
    subjectId: string;
    signerUserId: string | null;
    signedAt: string;
  }): Promise<'recorded' | 'ignored' | 'duplicate'> {
    if (
      input.template !== 'recovery_mandate' ||
      input.producerService !== 'recovery' ||
      input.subjectType !== 'recovery_case' ||
      !UUID.test(input.subjectId)
    ) {
      return 'ignored';
    }
    const parsed = new Date(input.signedAt);
    const signedAt = Number.isNaN(parsed.getTime()) ? this.deps.clock.now() : parsed;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const record = await this.deps.cases.find(input.subjectId.toLowerCase());
      if (!record || record.status !== 'draft' || record.mandate?.documentId !== input.documentId)
        return 'ignored';
      const state = unwrap(changeStatus(record, 'awaiting_fee'));
      const actor = input.signerUserId
        ? creditorActor(input.signerUserId)
        : { type: 'creditor' as const, id: null };
      const next: RecoveryCaseRecord = {
        ...record,
        status: state.status,
        mandate: { ...record.mandate, signedAt },
        documents: [
          ...record.documents,
          {
            id: this.deps.ids.next(),
            kind: 'mandate',
            label: 'Mandat de recouvrement signé',
            fileId: null,
            documentId: input.documentId,
            visibleToPartner: false,
            visibleToDebtor: false,
            addedBy: actor,
            addedAt: signedAt,
          },
        ],
        lastActionAt: signedAt,
        updatedAt: this.deps.clock.now(),
      };
      const changes = noChanges();
      changes.evidence.push(
        evidenceEntry(this.deps.ids, next, signedAt, actor, {
          action: 'mandate.signed',
          kind: 'document',
          summary:
            'Mandat signé par le créancier (signature électronique par code) ; frais de dossier à payer',
          ref: { type: 'document', id: input.documentId },
        }),
      );
      const outcome = await this.deps.cases.save(next, changes, {
        inbox: { eventId: input.eventId, consumer: MANDATE_SIGNATURE_CONSUMER },
      });
      if (outcome === 'saved') return 'recorded';
      if (outcome === 'duplicate') return 'duplicate';
    }
    throw CaseErrors.concurrentUpdate('draft');
  }
}
