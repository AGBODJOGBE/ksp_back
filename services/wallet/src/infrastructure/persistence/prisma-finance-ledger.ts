import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../prisma/generated';
import {
  type FinanceLedger,
  type FinanceTransaction,
  type FinanceTransactionDetail,
  type PlatformWalletSnapshot,
  type RevenueLine,
  type RevenueLineFilter,
  type RevenueTotal,
  type TransactionQuery,
} from '../../application/finance.ports';
import { type LedgerOverview, type PageRequest, type PageResult } from '../../application/ports';
import {
  type Activity,
  type Category,
  COMMISSION_DEDUCTED,
  REVENUE_ACCOUNTS,
  type RevenueAccount,
} from '../../domain/classification';
import { type Period } from '../../domain/finance-period';
import {
  type AccountCode,
  type Direction,
  type HolderType,
  INTERNAL_ACCOUNTS,
  type TransactionKind,
} from '../../domain/ledger';
import { PrismaService } from '../prisma/prisma.service';

type Reader = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;

/** Colonnes d'une transaction, avec son activité et son poste (colonnes calculées par la base). */
interface TransactionColumns {
  id: string;
  kind: string;
  caller: string;
  reference: string;
  holder_type: string;
  holder_id: string;
  amount: bigint;
  gross_amount: bigint | null;
  commission: bigint | null;
  commission_rate_bps: number | null;
  description: string;
  reverses_transaction_id: string | null;
  payout_id: string | null;
  actor_id: string | null;
  object_type: string | null;
  object_id: string | null;
  object_part: string | null;
  created_at: Date;
  activity: string;
  category: string;
  platform_revenue: bigint;
}

const num = (value: bigint | null): number | null => (value === null ? null : Number(value));

/** Comptes de produit, en liste SQL (constantes du domaine, jamais une valeur reçue). */
const REVENUE_ACCOUNTS_SQL = REVENUE_ACCOUNTS.map((account) => `'${account}'`).join(', ');
/** Effet d'une ligne sur un compte de produit (sens naturel : crédit). */
const SIGNED = "CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END";
/** Poste d'une ligne de produit : la commission retenue sur `ksp:commission`. */
const LINE_CATEGORY = `CASE WHEN e.account_code = 'ksp:commission' THEN '${COMMISSION_DEDUCTED}' ELSE t.category END`;

const TRANSACTION_COLUMNS =
  't.id, t.kind, t.caller, t.reference, t.holder_type, t.holder_id, t.amount, t.gross_amount, t.commission, ' +
  't.commission_rate_bps, t.description, t.reverses_transaction_id, t.payout_id, t.actor_id, t.object_type, ' +
  't.object_id, t.object_part, t.created_at, t.activity, t.category, ' +
  `COALESCE((SELECT SUM(${SIGNED}) FROM ledger_entries e WHERE e.transaction_id = t.id ` +
  `AND e.account_code IN (${REVENUE_ACCOUNTS_SQL})), 0)::bigint AS platform_revenue`;

function toTransaction(row: TransactionColumns): FinanceTransaction {
  return {
    id: row.id,
    kind: row.kind as TransactionKind,
    caller: row.caller,
    reference: row.reference,
    holder: { type: row.holder_type as HolderType, id: row.holder_id },
    amount: Number(row.amount),
    grossAmount: num(row.gross_amount),
    commission: num(row.commission),
    commissionRateBps: row.commission_rate_bps,
    description: row.description,
    reversesTransactionId: row.reverses_transaction_id,
    payoutId: row.payout_id,
    actorId: row.actor_id,
    object:
      row.object_type && row.object_id
        ? { type: row.object_type, id: row.object_id, part: row.object_part }
        : null,
    createdAt: row.created_at,
    activity: row.activity as Activity,
    category: row.category as Category,
    platformRevenue: Number(row.platform_revenue),
  };
}

/** Conditions SQL numérotées ($1, $2…) et leurs valeurs. */
class Where {
  readonly conditions: string[] = [];
  readonly values: unknown[] = [];

  add(condition: (placeholder: string) => string, value: unknown): this {
    this.values.push(value);
    this.conditions.push(condition(`$${this.values.length}`));
    return this;
  }

  /** Valeur d'une liste : une condition `IN` de plusieurs paramètres. */
  addIn(column: string, values: readonly string[]): this {
    const placeholders = values.map((value) => {
      this.values.push(value);
      return `$${this.values.length}`;
    });
    this.conditions.push(`${column} IN (${placeholders.join(', ')})`);
    return this;
  }

  sql(): string {
    return this.conditions.length ? `WHERE ${this.conditions.join(' AND ')}` : '';
  }
}

/**
 * Lectures de la finance dans le grand livre (ADR-065) : gains par activité et par poste, relevé des
 * comptes de produit, historique des transactions. Aucune écriture. L'activité et le poste sont les
 * colonnes calculées par la base (`activity`, `category`). Ordre : date puis identifiant, décroissants
 * (index `created_at, id`) ; le curseur est l'identifiant de la dernière ligne rendue.
 */
@Injectable()
export class PrismaFinanceLedger implements FinanceLedger {
  constructor(private readonly prisma: PrismaService) {}

  /** Gains et soldes lus dans une même transaction à instantané : leurs totaux se recoupent toujours. */
  async platformWallet(period: Period): Promise<PlatformWalletSnapshot> {
    return this.prisma.$transaction(
      async (db) => ({ totals: await this.totals(db, period), overview: await this.overview(db) }),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private async totals(db: Reader, period: Period): Promise<RevenueTotal[]> {
    const rows = await db.$queryRawUnsafe<
      { activity: string; category: string; total: bigint; period: bigint; period_lines: number }[]
    >(
      `SELECT t.activity, ${LINE_CATEGORY} AS category, SUM(${SIGNED})::bigint AS total, ` +
        `COALESCE(SUM(${SIGNED}) FILTER (WHERE e.created_at >= $1 AND e.created_at < $2), 0)::bigint AS period, ` +
        '(COUNT(*) FILTER (WHERE e.created_at >= $1 AND e.created_at < $2))::int AS period_lines ' +
        'FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id ' +
        `WHERE e.account_code IN (${REVENUE_ACCOUNTS_SQL}) GROUP BY 1, 2`,
      period.from,
      period.to,
    );
    return rows.map((row) => ({
      activity: row.activity as Activity,
      category: row.category as Category,
      periodAmount: Number(row.period),
      totalAmount: Number(row.total),
      periodLines: row.period_lines,
    }));
  }

  private async overview(db: Reader): Promise<LedgerOverview> {
    const rows = await db.$queryRawUnsafe<
      { kind: string; code: string | null; balance: bigint; accounts: number }[]
    >(
      "SELECT kind, CASE WHEN kind = 'internal' THEN code END AS code, " +
        'COALESCE(SUM(balance), 0)::bigint AS balance, COUNT(*)::int AS accounts ' +
        'FROM ledger_accounts GROUP BY 1, 2',
    );
    const internal = new Map(rows.filter((row) => row.code).map((row) => [row.code, Number(row.balance)]));
    const of = (kind: string) => rows.find((row) => row.kind === kind && !row.code);
    return {
      internal: INTERNAL_ACCOUNTS.map((account) => ({ account, balance: internal.get(account) ?? 0 })),
      owedToHolders: Number(of('holder')?.balance ?? 0n),
      holdersCount: of('holder')?.accounts ?? 0,
      owedToCustomers: Number(of('prepaid')?.balance ?? 0n),
      customersCount: of('prepaid')?.accounts ?? 0,
    };
  }

  async revenueStatement(filter: RevenueLineFilter, page: PageRequest): Promise<PageResult<RevenueLine>> {
    const where = new Where();
    // Le poste désigne son compte : la commission retenue est sur `ksp:commission`, le reste ailleurs.
    if (filter.category === COMMISSION_DEDUCTED) {
      where.addIn('e.account_code', ['ksp:commission']);
    } else if (filter.category) {
      where.addIn('e.account_code', ['ksp:service_revenue']);
      where.add((p) => `t.category = ${p}`, filter.category);
    } else {
      where.addIn('e.account_code', REVENUE_ACCOUNTS);
    }
    if (filter.activity) where.add((p) => `t.activity = ${p}`, filter.activity);
    if (filter.from) where.add((p) => `e.created_at >= ${p}`, filter.from);
    if (filter.to) where.add((p) => `e.created_at < ${p}`, filter.to);
    if (page.cursor) {
      where.add(
        (p) =>
          `(e.created_at, e.id) < (SELECT c.created_at, c.id FROM ledger_entries c WHERE c.id = ${p}::uuid)`,
        page.cursor,
      );
    }
    where.values.push(page.limit + 1);
    const rows = await this.prisma.$queryRawUnsafe<
      (TransactionColumns & {
        entry_id: string;
        account_code: string;
        direction: string;
        entry_amount: bigint;
        balance_after: bigint;
        entry_created_at: Date;
      })[]
    >(
      'SELECT e.id AS entry_id, e.account_code, e.direction, e.amount AS entry_amount, e.balance_after, ' +
        'e.created_at AS entry_created_at, t.id, t.kind, t.caller, t.holder_type, t.holder_id, t.description, ' +
        't.object_type, t.object_id, t.object_part, t.activity, t.category ' +
        'FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id ' +
        `${where.sql()} ORDER BY e.created_at DESC, e.id DESC LIMIT $${where.values.length}`,
      ...where.values,
    );
    const items = rows.slice(0, page.limit).map((row): RevenueLine => {
      const account = row.account_code as RevenueAccount;
      return {
        entryId: row.entry_id,
        transactionId: row.id,
        account,
        activity: row.activity as Activity,
        category: account === 'ksp:commission' ? COMMISSION_DEDUCTED : (row.category as Category),
        kind: row.kind as TransactionKind,
        amount: (row.direction === 'credit' ? 1 : -1) * Number(row.entry_amount),
        balanceAfter: Number(row.balance_after),
        holder: { type: row.holder_type as HolderType, id: row.holder_id },
        caller: row.caller,
        object:
          row.object_type && row.object_id
            ? { type: row.object_type, id: row.object_id, part: row.object_part }
            : null,
        description: row.description,
        createdAt: row.entry_created_at,
      };
    });
    return { items, nextCursor: rows.length > page.limit ? items.at(-1)!.entryId : null };
  }

  async listTransactions(
    query: TransactionQuery,
    page: PageRequest,
  ): Promise<PageResult<FinanceTransaction>> {
    const where = new Where();
    if (query.activities) where.addIn('t.activity', query.activities);
    if (query.category) where.add((p) => `t.category = ${p}`, query.category);
    if (query.withCommission) where.conditions.push('t.commission > 0');
    if (query.kind) where.add((p) => `t.kind = ${p}`, query.kind);
    if (query.from) where.add((p) => `t.created_at >= ${p}`, query.from);
    if (query.to) where.add((p) => `t.created_at < ${p}`, query.to);
    if (query.holder) {
      where.add((p) => `t.holder_type = ${p}`, query.holder.type);
      where.add((p) => `t.holder_id = ${p}::uuid`, query.holder.id);
    }
    if (query.object) {
      where.add((p) => `t.object_type = ${p}`, query.object.type);
      where.add((p) => `t.object_id = ${p}::uuid`, query.object.id);
    }
    if (query.caller) where.add((p) => `t.caller = ${p}`, query.caller);
    if (page.cursor) {
      where.add(
        (p) =>
          `(t.created_at, t.id) < (SELECT c.created_at, c.id FROM ledger_transactions c WHERE c.id = ${p}::uuid)`,
        page.cursor,
      );
    }
    where.values.push(page.limit + 1);
    const rows = await this.prisma.$queryRawUnsafe<TransactionColumns[]>(
      `SELECT ${TRANSACTION_COLUMNS} FROM ledger_transactions t ${where.sql()} ` +
        `ORDER BY t.created_at DESC, t.id DESC LIMIT $${where.values.length}`,
      ...where.values,
    );
    const items = rows.slice(0, page.limit).map(toTransaction);
    return { items, nextCursor: rows.length > page.limit ? items.at(-1)!.id : null };
  }

  async findTransaction(id: string): Promise<FinanceTransactionDetail | null> {
    const [row] = await this.prisma.$queryRawUnsafe<TransactionColumns[]>(
      `SELECT ${TRANSACTION_COLUMNS} FROM ledger_transactions t WHERE t.id = $1::uuid`,
      id,
    );
    if (!row) return null;
    const [entries, reversal] = await Promise.all([
      this.prisma.ledgerEntry.findMany({ where: { transactionId: id }, orderBy: { id: 'asc' } }),
      this.prisma.ledgerTransaction.findUnique({
        where: { reversesTransactionId: id },
        select: { id: true },
      }),
    ]);
    return {
      ...toTransaction(row),
      entries: entries.map((entry) => ({
        account: entry.accountCode as AccountCode,
        direction: entry.direction as Direction,
        amount: Number(entry.amount),
      })),
      reversedByTransactionId: reversal?.id ?? null,
    };
  }
}
