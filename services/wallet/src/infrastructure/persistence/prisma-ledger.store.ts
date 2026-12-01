import { appendToOutbox, createEnvelope, type SqlExecutor } from '@ksp/platform';
import { Injectable, Logger } from '@nestjs/common';
import { classify } from '../../domain/classification';
import {
  Prisma,
  type LedgerTransaction as TransactionRow,
  type WalletPayout as PayoutRow,
} from '../../../prisma/generated';
import {
  type LedgerOverview,
  type LedgerStore,
  type PageRequest,
  type PageResult,
  type PayoutFilter,
  type PrepaidSummary,
  type RecordOutcome,
  type StatementLine,
  type WalletPayoutRepository,
  type WalletSummary,
} from '../../application/ports';
import {
  type AccountCode,
  accountOf,
  type Direction,
  type Holder,
  holderAccount,
  holderAccountKind,
  type HolderType,
  INTERNAL_ACCOUNTS,
  isBalanced,
  type LedgerTransaction,
  prepaidAccount,
  type StatementAccount,
  type TransactionKind,
} from '../../domain/ledger';
import { type Operator, type WalletPayout, type WalletPayoutStatus } from '../../domain/wallet-payout';
import { PrismaService } from '../prisma/prisma.service';
import { mutableWithdrawalColumns, newWithdrawalRow, withdrawalsInProgress } from './prisma-withdrawals';
import { v7 as uuidv7 } from 'uuid';

type Tx = Prisma.TransactionClient;

const num = (value: bigint | null): number | null => (value === null ? null : Number(value));

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function payoutToDomain(row: PayoutRow): WalletPayout {
  return {
    id: row.id,
    caller: row.caller,
    idempotencyKey: row.idempotencyKey,
    holder: { type: row.holderType as HolderType, id: row.holderId },
    amount: Number(row.amount),
    status: row.status as WalletPayoutStatus,
    beneficiaryPhone: row.beneficiaryPhone,
    beneficiaryName: row.beneficiaryName,
    beneficiaryPhoneMasked: row.beneficiaryPhoneMasked,
    beneficiaryPhoneHash: row.beneficiaryPhoneHash,
    beneficiaryOperator: row.beneficiaryOperator as Operator,
    paymentPayoutId: row.paymentPayoutId,
    holdTransactionId: row.holdTransactionId,
    settlementTransactionId: row.settlementTransactionId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    submittedAt: row.submittedAt,
    completedAt: row.completedAt,
    failedAt: row.failedAt,
    version: row.version,
  };
}

/** Colonnes modifiables d'un reversement (titulaire, montant et retenue ne changent jamais). */
function mutablePayoutColumns(payout: WalletPayout) {
  return {
    status: payout.status,
    beneficiaryPhone: payout.beneficiaryPhone,
    beneficiaryName: payout.beneficiaryName,
    paymentPayoutId: payout.paymentPayoutId,
    settlementTransactionId: payout.settlementTransactionId,
    updatedAt: payout.updatedAt,
    submittedAt: payout.submittedAt,
    completedAt: payout.completedAt,
    failedAt: payout.failedAt,
  };
}

/** Le sous-ensemble du client Prisma utile aux lectures (client ou transaction). */
type Reader = Pick<Tx, 'ledgerTransaction' | 'ledgerEntry'>;

async function withEntries(db: Reader, rows: TransactionRow[]): Promise<LedgerTransaction[]> {
  if (rows.length === 0) return [];
  const entries = await db.ledgerEntry.findMany({
    where: { transactionId: { in: rows.map((row) => row.id) } },
    orderBy: { id: 'asc' },
  });
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind as TransactionKind,
    caller: row.caller,
    reference: row.reference,
    holder: { type: row.holderType as HolderType, id: row.holderId },
    amount: Number(row.amount),
    grossAmount: num(row.grossAmount),
    commission: num(row.commission),
    commissionRateBps: row.commissionRateBps,
    description: row.description,
    reversesTransactionId: row.reversesTransactionId,
    payoutId: row.payoutId,
    actorId: row.actorId,
    object:
      row.objectType && row.objectId
        ? { type: row.objectType, id: row.objectId, part: row.objectPart }
        : null,
    createdAt: row.createdAt,
    entries: entries
      .filter((entry) => entry.transactionId === row.id)
      .map((entry) => ({
        account: entry.accountCode as AccountCode,
        direction: entry.direction as Direction,
        amount: Number(entry.amount),
      })),
  }));
}

/** Annulation de toute la transaction Prisma, avec l'issue à rendre. */
class Abort extends Error {
  constructor(readonly outcome: RecordOutcome) {
    super(outcome.kind);
  }
}

/**
 * Grand livre et reversements dans PostgreSQL (ADR-042). Les soldes et `balance_after` sont tenus
 * par un déclencheur à chaque écriture, l'équilibre de chaque transaction est vérifié par la base à
 * la validation, et les écritures y sont immuables (mise à jour et suppression refusées).
 */
@Injectable()
export class PrismaLedgerStore implements LedgerStore, WalletPayoutRepository {
  private readonly logger = new Logger(PrismaLedgerStore.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: Parameters<LedgerStore['record']>[0]): Promise<RecordOutcome> {
    const tx = input.transaction;
    if (!isBalanced(tx.entries)) throw new Error(`Transaction ${tx.id} déséquilibrée.`);
    try {
      const outcome = await this.prisma.$transaction(async (db) => {
        if (input.inbox) {
          const inserted = await db.$executeRawUnsafe(
            'INSERT INTO processed_events (event_id, consumer, processed_at) VALUES ($1::uuid, $2, now()) ' +
              'ON CONFLICT DO NOTHING',
            input.inbox.eventId,
            input.inbox.consumer,
          );
          if (inserted === 0) throw new Abort({ kind: 'already_processed' });
        }
        // Compte touché : fonds dus au titulaire, ou son portefeuille prépayé (ADR-046).
        const holderCode = accountOf(tx);
        // Compte du titulaire créé au besoin, puis verrouillé : le solde contrôlé ne bouge plus.
        await db.$executeRawUnsafe(
          'INSERT INTO ledger_accounts (code, kind, holder_type, holder_id, normal_side) ' +
            "VALUES ($1, $2, $3, $4::uuid, 'credit') ON CONFLICT DO NOTHING",
          holderCode,
          holderAccountKind(tx.kind),
          tx.holder.type,
          tx.holder.id,
        );
        const [locked] = await db.$queryRawUnsafe<{ balance: bigint }[]>(
          'SELECT balance FROM ledger_accounts WHERE code = $1 FOR UPDATE',
          holderCode,
        );
        const balance = Number(locked?.balance ?? 0);
        if (input.requireHolderBalance !== undefined && balance < input.requireHolderBalance) {
          throw new Abort({ kind: 'insufficient', balance });
        }
        await db.ledgerTransaction.create({
          data: {
            id: tx.id,
            kind: tx.kind,
            caller: tx.caller,
            reference: tx.reference,
            holderType: tx.holder.type,
            holderId: tx.holder.id,
            amount: BigInt(tx.amount),
            grossAmount: tx.grossAmount === null ? null : BigInt(tx.grossAmount),
            commission: tx.commission === null ? null : BigInt(tx.commission),
            commissionRateBps: tx.commissionRateBps,
            description: tx.description,
            reversesTransactionId: tx.reversesTransactionId,
            payoutId: tx.payoutId,
            actorId: tx.actorId,
            objectType: tx.object?.type ?? null,
            objectId: tx.object?.id ?? null,
            objectPart: tx.object?.part ?? null,
            createdAt: tx.createdAt,
          },
        });
        // Une ligne à la fois : le déclencheur met à jour le solde de chaque compte dans l'ordre.
        for (const line of tx.entries) {
          await db.ledgerEntry.create({
            data: {
              id: uuidv7(),
              transactionId: tx.id,
              accountCode: line.account,
              direction: line.direction,
              amount: BigInt(line.amount),
              createdAt: tx.createdAt,
            },
          });
        }
        if (input.createPayout) {
          const payout = input.createPayout;
          await db.walletPayout.create({
            data: {
              id: payout.id,
              caller: payout.caller,
              idempotencyKey: payout.idempotencyKey,
              holderType: payout.holder.type,
              holderId: payout.holder.id,
              amount: BigInt(payout.amount),
              beneficiaryPhoneMasked: payout.beneficiaryPhoneMasked,
              beneficiaryPhoneHash: payout.beneficiaryPhoneHash,
              beneficiaryOperator: payout.beneficiaryOperator,
              holdTransactionId: payout.holdTransactionId,
              createdAt: payout.createdAt,
              version: payout.version,
              ...mutablePayoutColumns(payout),
            },
          });
        }
        if (input.updatePayout) {
          const { count } = await db.walletPayout.updateMany({
            where: { id: input.updatePayout.id, version: input.updatePayout.version },
            data: { ...mutablePayoutColumns(input.updatePayout), version: { increment: 1 } },
          });
          if (count === 0) throw new Abort({ kind: 'conflict' });
        }
        if (input.createWithdrawal) {
          await db.walletWithdrawal.create({ data: newWithdrawalRow(input.createWithdrawal) });
        }
        if (input.updateWithdrawal) {
          const { count } = await db.walletWithdrawal.updateMany({
            where: { id: input.updateWithdrawal.id, version: input.updateWithdrawal.version },
            data: { ...mutableWithdrawalColumns(input.updateWithdrawal), version: { increment: 1 } },
          });
          if (count === 0) throw new Abort({ kind: 'conflict' });
        }
        const [after] = await db.$queryRawUnsafe<{ balance: bigint }[]>(
          'SELECT balance FROM ledger_accounts WHERE code = $1',
          holderCode,
        );
        const holderBalance = Number(after?.balance ?? 0);
        for (const event of input.events?.(holderBalance) ?? []) {
          await appendToOutbox(
            db as unknown as SqlExecutor,
            createEnvelope(event.type, event.payload as never, {
              producer: 'wallet',
              ...(event.version ? { version: event.version } : {}),
            }),
          );
        }
        return { kind: 'recorded', transaction: tx, holderBalance } as const;
      });
      this.reportUnclassified(tx);
      return outcome;
    } catch (error) {
      if (error instanceof Abort) return error.outcome;
      // Référence, annulation ou clé de reversement déjà enregistrées (envoi simultané).
      if (isUniqueViolation(error)) return { kind: 'duplicate' };
      throw error;
    }
  }

  /**
   * ADR-065 : une transaction que la règle de classement ne connaît pas est écrite quand même (la
   * base la classe `wallet` / `other`) et signalée ici, sans montant ni titulaire, pour que la règle
   * soit complétée.
   */
  private reportUnclassified(tx: LedgerTransaction): void {
    const classification = classify({
      kind: tx.kind,
      caller: tx.caller,
      objectType: tx.object?.type ?? null,
      objectPart: tx.object?.part ?? null,
      holderType: tx.holder.type,
    });
    if (classification.known) return;
    this.logger.warn(
      `Transaction ${tx.id} sans activité connue (classée wallet/other) : sorte ${tx.kind}, ` +
        `appelant ${tx.caller}, objet ${tx.object?.type ?? 'aucun'}, part ${tx.object?.part ?? 'aucune'}`,
    );
  }

  async findTransaction(id: string): Promise<LedgerTransaction | null> {
    const row = await this.prisma.ledgerTransaction.findUnique({ where: { id } });
    return row ? ((await withEntries(this.prisma, [row]))[0] ?? null) : null;
  }

  async findByReference(caller: string, reference: string): Promise<LedgerTransaction | null> {
    const row = await this.prisma.ledgerTransaction.findUnique({
      where: { caller_reference: { caller, reference } },
    });
    return row ? ((await withEntries(this.prisma, [row]))[0] ?? null) : null;
  }

  async findReversalOf(transactionId: string): Promise<LedgerTransaction | null> {
    const row = await this.prisma.ledgerTransaction.findUnique({
      where: { reversesTransactionId: transactionId },
    });
    return row ? ((await withEntries(this.prisma, [row]))[0] ?? null) : null;
  }

  async summary(holder: Holder): Promise<WalletSummary> {
    const code = holderAccount(holder);
    const where = { holderType: holder.type, holderId: holder.id };
    const [account, last, collected, reversed, inProgress, paidOut] = await Promise.all([
      this.prisma.ledgerAccount.findUnique({ where: { code } }),
      this.prisma.ledgerEntry.findFirst({ where: { accountCode: code }, orderBy: { id: 'desc' } }),
      this.prisma.ledgerTransaction.aggregate({
        where: { ...where, kind: 'collection' },
        _sum: { amount: true },
      }),
      this.prisma.ledgerTransaction.aggregate({
        where: { ...where, kind: 'reversal' },
        _sum: { amount: true },
      }),
      this.prisma.walletPayout.aggregate({
        where: { ...where, status: { in: ['pending_submission', 'submitted'] } },
        _sum: { amount: true },
      }),
      this.prisma.walletPayout.aggregate({
        where: { ...where, status: 'completed' },
        _sum: { amount: true },
      }),
    ]);
    const sum = (value: bigint | null) => Number(value ?? 0n);
    return {
      holder,
      balance: Number(account?.balance ?? 0n),
      payoutsInProgress: sum(inProgress._sum.amount),
      totalCollected: sum(collected._sum.amount) - sum(reversed._sum.amount),
      totalPaidOut: sum(paidOut._sum.amount),
      lastEntryAt: last?.createdAt ?? null,
      prepaid: await this.prepaidSummary(holder),
    };
  }

  async prepaidSummary(holder: Holder): Promise<PrepaidSummary> {
    const code = prepaidAccount(holder);
    const [account, last, inProgress] = await Promise.all([
      this.prisma.ledgerAccount.findUnique({ where: { code } }),
      this.prisma.ledgerEntry.findFirst({ where: { accountCode: code }, orderBy: { id: 'desc' } }),
      withdrawalsInProgress(this.prisma, holder),
    ]);
    return {
      holder,
      balance: Number(account?.balance ?? 0n),
      lastEntryAt: last?.createdAt ?? null,
      withdrawalsInProgress: inProgress,
    };
  }

  withdrawalsInProgress(holder: Holder): Promise<number> {
    return withdrawalsInProgress(this.prisma, holder);
  }

  /** Écritures des comptes demandés, les plus récentes d'abord (identifiants UUID v7 triables). */
  async statement(
    holder: Holder,
    accounts: readonly StatementAccount[],
    page: PageRequest,
  ): Promise<PageResult<StatementLine>> {
    const codes = new Map<string, StatementAccount>(
      accounts.map((account) => [
        account === 'prepaid' ? prepaidAccount(holder) : holderAccount(holder),
        account,
      ]),
    );
    const entries = await this.prisma.ledgerEntry.findMany({
      where: { accountCode: { in: [...codes.keys()] }, ...(page.cursor ? { id: { lt: page.cursor } } : {}) },
      orderBy: { id: 'desc' },
      take: page.limit + 1,
    });
    const shown = entries.slice(0, page.limit);
    const rows = await this.prisma.ledgerTransaction.findMany({
      where: { id: { in: [...new Set(shown.map((entry) => entry.transactionId))] } },
    });
    const transactions = new Map((await withEntries(this.prisma, rows)).map((t) => [t.id, t]));
    const payoutIds = [...transactions.values()].map((t) => t.payoutId).filter((id): id is string => !!id);
    const payouts = new Map(
      (await this.prisma.walletPayout.findMany({ where: { id: { in: payoutIds } } })).map((p) => [
        p.id,
        p.status as WalletPayoutStatus,
      ]),
    );
    const items = shown.map((entry) => {
      const transaction = transactions.get(entry.transactionId)!;
      return {
        entryId: entry.id,
        account: codes.get(entry.accountCode)!,
        transaction,
        direction: entry.direction as Direction,
        amount: Number(entry.amount),
        balanceAfter: Number(entry.balanceAfter),
        payoutStatus: transaction.payoutId ? (payouts.get(transaction.payoutId) ?? null) : null,
      };
    });
    return { items, nextCursor: entries.length > page.limit ? items.at(-1)!.entryId : null };
  }

  async listUncheckedDebits(before: Date, limit: number): Promise<LedgerTransaction[]> {
    const rows = await this.prisma.$queryRawUnsafe<TransactionRow[]>(
      'SELECT t.id FROM ledger_transactions t ' +
        "WHERE t.kind = 'service_payment' AND t.created_at < $1 " +
        'AND NOT EXISTS (SELECT 1 FROM debit_checks c WHERE c.transaction_id = t.id) ' +
        'AND NOT EXISTS (SELECT 1 FROM ledger_transactions r WHERE r.reverses_transaction_id = t.id) ' +
        'ORDER BY t.created_at LIMIT $2',
      before,
      limit,
    );
    if (rows.length === 0) return [];
    const full = await this.prisma.ledgerTransaction.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
      orderBy: { createdAt: 'asc' },
    });
    return withEntries(this.prisma, full);
  }

  async markDebitChecked(transactionId: string, outcome: 'recorded' | 'refunded', at: Date): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      'INSERT INTO debit_checks (transaction_id, outcome, checked_at) VALUES ($1::uuid, $2, $3) ' +
        'ON CONFLICT DO NOTHING',
      transactionId,
      outcome,
      at,
    );
  }

  async overview(): Promise<LedgerOverview> {
    const [internal, holders, customers] = await Promise.all([
      this.prisma.ledgerAccount.findMany({ where: { kind: 'internal' } }),
      this.prisma.ledgerAccount.aggregate({
        where: { kind: 'holder' },
        _sum: { balance: true },
        _count: true,
      }),
      this.prisma.ledgerAccount.aggregate({
        where: { kind: 'prepaid' },
        _sum: { balance: true },
        _count: true,
      }),
    ]);
    const balances = new Map(internal.map((account) => [account.code, Number(account.balance)]));
    return {
      internal: INTERNAL_ACCOUNTS.map((account) => ({ account, balance: balances.get(account) ?? 0 })),
      owedToHolders: Number(holders._sum.balance ?? 0n),
      holdersCount: holders._count,
      owedToCustomers: Number(customers._sum.balance ?? 0n),
      customersCount: customers._count,
    };
  }

  // --- Reversements -------------------------------------------------------------------------------

  async findById(id: string): Promise<WalletPayout | null> {
    const row = await this.prisma.walletPayout.findUnique({ where: { id } });
    return row ? payoutToDomain(row) : null;
  }

  async findByKey(caller: string, idempotencyKey: string): Promise<WalletPayout | null> {
    const row = await this.prisma.walletPayout.findUnique({
      where: { caller_idempotencyKey: { caller, idempotencyKey } },
    });
    return row ? payoutToDomain(row) : null;
  }

  async save(payout: WalletPayout): Promise<boolean> {
    const { count } = await this.prisma.walletPayout.updateMany({
      where: { id: payout.id, version: payout.version },
      data: { ...mutablePayoutColumns(payout), version: { increment: 1 } },
    });
    return count === 1;
  }

  async list(filter: PayoutFilter, page: PageRequest): Promise<PageResult<WalletPayout>> {
    const rows = await this.prisma.walletPayout.findMany({
      where: {
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.holder ? { holderType: filter.holder.type, holderId: filter.holder.id } : {}),
        ...(page.cursor ? { id: { lt: page.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: page.limit + 1,
    });
    const items = rows.slice(0, page.limit).map(payoutToDomain);
    return { items, nextCursor: rows.length > page.limit ? items.at(-1)!.id : null };
  }

  async listPendingSubmission(limit: number): Promise<WalletPayout[]> {
    const rows = await this.prisma.walletPayout.findMany({
      where: { status: 'pending_submission' },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return rows.map(payoutToDomain);
  }
}
