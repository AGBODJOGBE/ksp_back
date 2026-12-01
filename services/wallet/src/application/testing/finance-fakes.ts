import { classify, isRevenueAccount, revenueCategory } from '../../domain/classification';
import { type Period } from '../../domain/finance-period';
import {
  type FinanceLedger,
  type FinanceTransaction,
  type FinanceTransactionDetail,
  type PlatformWalletSnapshot,
  type RevenueLine,
  type RevenueLineFilter,
  type RevenueTotal,
  type TransactionQuery,
} from '../finance.ports';
import { type PageRequest, type PageResult } from '../ports';
import { type InMemoryWallet } from './fakes';

/** Les plus récentes d'abord : date, puis identifiant. */
const newestFirst = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }) =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1);

function pageOf<T>(rows: T[], id: (row: T) => string, page: PageRequest): PageResult<T> {
  const start = page.cursor ? rows.findIndex((row) => id(row) === page.cursor) + 1 : 0;
  const items = rows.slice(start, start + page.limit);
  return { items, nextCursor: rows.length > start + page.limit ? id(items.at(-1)!) : null };
}

/**
 * Lectures de la finance sur le grand livre en mémoire, classé par la règle du domaine (la base
 * applique la même règle : colonnes calculées, comparées au domaine par le test d'intégration).
 */
export class InMemoryFinanceLedger implements FinanceLedger {
  constructor(private readonly wallet: InMemoryWallet) {}

  private lines(): RevenueLine[] {
    return this.wallet.entries
      .flatMap((entry): RevenueLine[] => {
        if (!isRevenueAccount(entry.account)) return [];
        const transaction = this.wallet.transactions.get(entry.transactionId)!;
        const { activity, category } = this.classified(transaction.id);
        return [
          {
            entryId: entry.id,
            transactionId: transaction.id,
            account: entry.account,
            activity,
            category: revenueCategory(entry.account, category),
            kind: transaction.kind,
            amount: entry.direction === 'credit' ? entry.amount : -entry.amount,
            balanceAfter: entry.balanceAfter,
            holder: transaction.holder,
            caller: transaction.caller,
            object: transaction.object,
            description: transaction.description,
            createdAt: transaction.createdAt,
          },
        ];
      })
      .sort((a, b) => newestFirst({ ...a, id: a.entryId }, { ...b, id: b.entryId }));
  }

  private classified(id: string): FinanceTransaction {
    const { entries, ...transaction } = this.wallet.transactions.get(id)!;
    const { activity, category } = classify({
      kind: transaction.kind,
      caller: transaction.caller,
      objectType: transaction.object?.type ?? null,
      objectPart: transaction.object?.part ?? null,
      holderType: transaction.holder.type,
    });
    const platformRevenue = entries
      .filter((line) => isRevenueAccount(line.account))
      .reduce((sum, line) => sum + (line.direction === 'credit' ? line.amount : -line.amount), 0);
    return { ...transaction, activity, category, platformRevenue };
  }

  async platformWallet(period: Period): Promise<PlatformWalletSnapshot> {
    const totals = new Map<string, RevenueTotal>();
    for (const line of this.lines()) {
      const key = `${line.activity}/${line.category}`;
      const total = totals.get(key) ?? {
        activity: line.activity,
        category: line.category,
        periodAmount: 0,
        totalAmount: 0,
        periodLines: 0,
      };
      total.totalAmount += line.amount;
      if (line.createdAt >= period.from && line.createdAt < period.to) {
        total.periodAmount += line.amount;
        total.periodLines += 1;
      }
      totals.set(key, total);
    }
    return { totals: [...totals.values()], overview: await this.wallet.overview() };
  }

  async revenueStatement(filter: RevenueLineFilter, page: PageRequest): Promise<PageResult<RevenueLine>> {
    const rows = this.lines().filter(
      (line) =>
        (!filter.activity || line.activity === filter.activity) &&
        (!filter.category || line.category === filter.category) &&
        (!filter.from || line.createdAt >= filter.from) &&
        (!filter.to || line.createdAt < filter.to),
    );
    return pageOf(rows, (line) => line.entryId, page);
  }

  async listTransactions(
    query: TransactionQuery,
    page: PageRequest,
  ): Promise<PageResult<FinanceTransaction>> {
    const rows = [...this.wallet.transactions.keys()]
      .map((id) => this.classified(id))
      .filter(
        (t) =>
          (!query.activities || query.activities.includes(t.activity)) &&
          (!query.category || t.category === query.category) &&
          (!query.withCommission || (t.commission ?? 0) > 0) &&
          (!query.kind || t.kind === query.kind) &&
          (!query.from || t.createdAt >= query.from) &&
          (!query.to || t.createdAt < query.to) &&
          (!query.holder || (t.holder.type === query.holder.type && t.holder.id === query.holder.id)) &&
          (!query.object || (t.object?.type === query.object.type && t.object.id === query.object.id)) &&
          (!query.caller || t.caller === query.caller),
      )
      .sort(newestFirst);
    return pageOf(rows, (t) => t.id, page);
  }

  async findTransaction(id: string): Promise<FinanceTransactionDetail | null> {
    const transaction = this.wallet.transactions.get(id);
    if (!transaction) return null;
    const reversal = await this.wallet.findReversalOf(id);
    return {
      ...this.classified(id),
      entries: transaction.entries,
      reversedByTransactionId: reversal?.id ?? null,
    };
  }
}
