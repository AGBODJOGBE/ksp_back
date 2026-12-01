import { type Activity, type Category, type RevenueAccount } from '../domain/classification';
import { type Period } from '../domain/finance-period';
import { type EntryLine, type Holder, type PaidObject, type TransactionKind } from '../domain/ledger';
import { type ExportedTransaction } from '../domain/transactions-csv';
import { type Clock, type LedgerOverview, type PageRequest, type PageResult } from './ports';

/** Gain d'un poste d'une activité : sur la période, puis depuis l'origine (signés). */
export interface RevenueTotal {
  activity: Activity;
  /** Poste de produit : celui de la transaction, ou `commission_deducted` sur `ksp:commission`. */
  category: Category;
  periodAmount: number;
  totalAmount: number;
  /** Lignes de produit de la période. */
  periodLines: number;
}

/** Gains par poste et soldes des comptes, lus au même instant. */
export interface PlatformWalletSnapshot {
  totals: RevenueTotal[];
  overview: LedgerOverview;
}

/** Une ligne d'un compte de produit de KSP. */
export interface RevenueLine {
  entryId: string;
  transactionId: string;
  account: RevenueAccount;
  activity: Activity;
  category: Category;
  kind: TransactionKind;
  /** Signé : positif quand KSP gagne. */
  amount: number;
  balanceAfter: number;
  holder: Holder;
  caller: string;
  object: PaidObject | null;
  description: string;
  createdAt: Date;
}

export interface RevenueLineFilter {
  activity?: Activity;
  category?: Category;
  from?: Date;
  to?: Date;
}

/** Une transaction classée, avec ce qu'elle a rapporté à KSP. */
export type FinanceTransaction = ExportedTransaction;

export interface FinanceTransactionDetail extends FinanceTransaction {
  entries: EntryLine[];
  /** Transaction qui annule ou rembourse celle-ci ; null sinon. */
  reversedByTransactionId: string | null;
}

export interface TransactionQuery {
  /** Activités lisibles : celles de l'appelant, réduites par ses filtres ; null : toutes. */
  activities: readonly Activity[] | null;
  /** Poste de la transaction (jamais `commission_deducted`, traduit par `withCommission`). */
  category?: Category;
  /** Encaissements et annulations qui portent une commission. */
  withCommission?: boolean;
  kind?: TransactionKind;
  from?: Date;
  to?: Date;
  holder?: Holder;
  object?: { type: string; id: string };
  caller?: string;
}

/**
 * Lectures de la finance dans le grand livre (ADR-065). Aucune écriture : le circuit de l'argent ne
 * change pas. Les plus récentes d'abord (date, puis identifiant) ; le curseur est l'identifiant de
 * la dernière ligne rendue.
 */
export interface FinanceLedger {
  platformWallet(period: Period): Promise<PlatformWalletSnapshot>;
  revenueStatement(filter: RevenueLineFilter, page: PageRequest): Promise<PageResult<RevenueLine>>;
  listTransactions(query: TransactionQuery, page: PageRequest): Promise<PageResult<FinanceTransaction>>;
  findTransaction(id: string): Promise<FinanceTransactionDetail | null>;
}

export interface FinanceDeps {
  finance: FinanceLedger;
  clock: Clock;
}
