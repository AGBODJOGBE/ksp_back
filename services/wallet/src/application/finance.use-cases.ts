import { AppError, hasPermission, requireRecentMfa, requireUser } from '@ksp/platform';
import {
  ACTIVITIES,
  type Activity,
  activitiesOf,
  CATEGORIES,
  type Category,
  categoriesOf,
  COMMISSION_DEDUCTED,
  REVENUE_ACCOUNTS,
  type RevenueAccount,
} from '../domain/classification';
import { currentMonth, exceedsExportLimit, EXPORT_MAX_DAYS, parseInstant } from '../domain/finance-period';
import { type Holder, type TransactionKind } from '../domain/ledger';
import { CSV_BOM, csvHeader, csvLine } from '../domain/transactions-csv';
import {
  type FinanceDeps,
  type FinanceTransaction,
  type FinanceTransactionDetail,
  type RevenueLine,
  type RevenueLineFilter,
  type TransactionQuery,
} from './finance.ports';
import { type PageRequest, type PageResult } from './ports';
import { FINANCE_PERMISSIONS } from './rbac/permission-catalog';
import {
  BACKOFFICE_MFA_MAX_AGE_SECONDS,
  OBJECT_TYPE,
  oneOf,
  requireHolder,
  requireUuid,
  WalletErrors,
} from './shared';

const TRANSACTION_KINDS: readonly TransactionKind[] = [
  'collection',
  'reversal',
  'payout_hold',
  'payout_settlement',
  'payout_release',
  'top_up',
  'service_payment',
  'refund',
  'service_credit',
  'withdrawal_hold',
  'withdrawal_settlement',
  'withdrawal_release',
];
/** Services qui écrivent dans le grand livre. */
const CALLERS = ['cleaning', 'billing', 'recovery', 'wallet'] as const;
/** Transactions par morceau d'export : un morceau tient dans un message gRPC. */
export const EXPORT_CHUNK_ROWS = 1_000;

const forbidden = (permission: string) =>
  AppError.forbidden('AUTH_FORBIDDEN', "Vous n'avez pas les droits nécessaires pour cette action.", {
    permission,
  });

/**
 * Permission de la finance : portée par le jeton et valable partout (jamais limitée à une commune),
 * avec la double authentification du back-office.
 */
function requireFinancePermission(permission: string): void {
  if (!hasPermission(requireUser(), permission)) throw forbidden(permission);
  requireRecentMfa(BACKOFFICE_MFA_MAX_AGE_SECONDS);
}

/** Activités dont l'appelant lit les transactions : toutes, ou celles de ses permissions par activité. */
type Scope = 'all' | readonly Activity[];

function transactionScope(): Scope {
  const user = requireUser();
  let scope: Scope;
  if (hasPermission(user, FINANCE_PERMISSIONS.transactions)) {
    scope = 'all';
  } else {
    scope = (
      Object.keys(FINANCE_PERMISSIONS.activity) as (keyof typeof FINANCE_PERMISSIONS.activity)[]
    ).filter((activity) => hasPermission(user, FINANCE_PERMISSIONS.activity[activity]));
    if (scope.length === 0) throw forbidden(FINANCE_PERMISSIONS.transactions);
  }
  requireRecentMfa(BACKOFFICE_MFA_MAX_AGE_SECONDS);
  return scope;
}

/**
 * Activités lues : celle demandée si l'appelant y a droit (sinon refus), à défaut toutes celles de
 * sa portée. Le filtre est forcé ici, jamais laissé au client.
 */
function readableActivities(scope: Scope, requested: Activity | undefined): readonly Activity[] | null {
  if (requested === undefined) return scope === 'all' ? null : scope;
  if (scope !== 'all' && !scope.includes(requested)) {
    throw forbidden(
      requested === 'wallet' ? FINANCE_PERMISSIONS.transactions : FINANCE_PERMISSIONS.activity[requested],
    );
  }
  return [requested];
}

function optionalInstant(field: string, value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const instant = parseInstant(value);
  if (!instant) throw WalletErrors.invalid(field, 'Date ISO 8601 avec fuseau attendue.');
  return instant;
}

/** Période facultative : la fin ne précède jamais le début. */
function optionalPeriod(input: { from?: string | undefined; to?: string | undefined }): {
  from?: Date;
  to?: Date;
} {
  const from = optionalInstant('from', input.from);
  const to = optionalInstant('to', input.to);
  if (from && to && to.getTime() < from.getTime()) {
    throw WalletErrors.invalid('to', 'La fin de la période précède son début.');
  }
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

const optionalActivity = (value: string | undefined): Activity | undefined =>
  value ? oneOf('activity', value, ACTIVITIES) : undefined;
const optionalCategory = (value: string | undefined): Category | undefined =>
  value ? oneOf('category', value, CATEGORIES) : undefined;

export interface PlatformWalletCategoryView {
  category: Category;
  amount: number;
  totalAmount: number;
  linesCount: number;
}

export interface PlatformWalletView {
  from: Date;
  to: Date;
  revenue: number;
  totalRevenue: number;
  activities: {
    activity: Activity;
    amount: number;
    totalAmount: number;
    categories: PlatformWalletCategoryView[];
  }[];
  revenueAccounts: { account: RevenueAccount; balance: number }[];
  thirdPartyFunds: {
    customerWallets: number;
    customerWalletsCount: number;
    owedToCreditors: number;
    creditorsCount: number;
    recoveryProvisions: number;
    payoutsInTransit: number;
    withdrawalsInTransit: number;
    total: number;
  };
  fundsHeld: number;
  balanced: boolean;
}

/**
 * Portefeuille de la plateforme (ADR-065) : ce que KSP a gagné par activité et par poste, sur la
 * période et depuis l'origine, et à part l'argent qui n'est pas à KSP. Les totaux sont recoupés avec
 * les soldes des comptes internes, lus au même instant ; `balanced` signale le moindre écart.
 */
export class GetPlatformWalletUseCase {
  constructor(private readonly deps: FinanceDeps) {}

  async execute(input: { from?: string | undefined; to?: string | undefined }): Promise<PlatformWalletView> {
    requireFinancePermission(FINANCE_PERMISSIONS.platformWallet);
    const now = this.deps.clock.now();
    const asked = optionalPeriod(input);
    const from = asked.from ?? currentMonth(now).from;
    const to = asked.to ?? now;
    if (to.getTime() < from.getTime()) {
      throw WalletErrors.invalid('to', 'La fin de la période précède son début.');
    }

    const { totals, overview } = await this.deps.finance.platformWallet({ from, to });
    const activities = ACTIVITIES.map((activity) => {
      const categories = categoriesOf(activity)
        .map((category) => totals.find((total) => total.activity === activity && total.category === category))
        .filter((total) => total !== undefined)
        .map((total) => ({
          category: total.category,
          amount: total.periodAmount,
          totalAmount: total.totalAmount,
          linesCount: total.periodLines,
        }));
      return {
        activity,
        amount: categories.reduce((sum, category) => sum + category.amount, 0),
        totalAmount: categories.reduce((sum, category) => sum + category.totalAmount, 0),
        categories,
      };
    }).filter((activity) => activity.categories.length > 0);

    const balance = (account: string) =>
      overview.internal.find((entry) => entry.account === account)?.balance ?? 0;
    const revenueAccounts = REVENUE_ACCOUNTS.map((account) => ({ account, balance: balance(account) }));
    const thirdParty = {
      customerWallets: overview.owedToCustomers,
      customerWalletsCount: overview.customersCount,
      owedToCreditors: overview.owedToHolders,
      creditorsCount: overview.holdersCount,
      recoveryProvisions: balance('ksp:recovery_provisions'),
      payoutsInTransit: balance('ksp:payouts_in_transit'),
      withdrawalsInTransit: balance('ksp:prepaid_withdrawals_in_transit'),
    };
    const thirdPartyTotal =
      thirdParty.customerWallets +
      thirdParty.owedToCreditors +
      thirdParty.recoveryProvisions +
      thirdParty.payoutsInTransit +
      thirdParty.withdrawalsInTransit;
    const totalRevenue = activities.reduce((sum, activity) => sum + activity.totalAmount, 0);
    const fundsHeld = balance('ksp:collections') + balance('ksp:prepaid_funds');
    return {
      from,
      to,
      revenue: activities.reduce((sum, activity) => sum + activity.amount, 0),
      totalRevenue,
      activities,
      revenueAccounts,
      thirdPartyFunds: { ...thirdParty, total: thirdPartyTotal },
      fundsHeld,
      balanced:
        totalRevenue === revenueAccounts.reduce((sum, account) => sum + account.balance, 0) &&
        fundsHeld === totalRevenue + thirdPartyTotal,
    };
  }
}

/** Relevé des comptes de produit de KSP, les plus récentes d'abord. */
export class ListPlatformWalletStatementUseCase {
  constructor(private readonly deps: FinanceDeps) {}

  async execute(input: {
    page: PageRequest;
    activity?: string | undefined;
    category?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  }): Promise<PageResult<RevenueLine>> {
    requireFinancePermission(FINANCE_PERMISSIONS.platformWallet);
    const activity = optionalActivity(input.activity);
    const category = optionalCategory(input.category);
    const filter: RevenueLineFilter = {
      ...(activity ? { activity } : {}),
      ...(category ? { category } : {}),
      ...optionalPeriod(input),
    };
    return this.deps.finance.revenueStatement(filter, input.page);
  }
}

export interface TransactionFilterInput {
  activity?: string | undefined;
  category?: string | undefined;
  kind?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  holder?: { type: string; id: string } | undefined;
  objectType?: string | undefined;
  objectId?: string | undefined;
  caller?: string | undefined;
}

/**
 * Requête d'une liste de transactions : filtres validés, puis réduits aux activités que l'appelant
 * peut lire. null : aucune ligne ne peut correspondre (poste d'une activité hors de sa portée).
 */
function transactionQuery(scope: Scope, input: TransactionFilterInput): TransactionQuery | null {
  let activities = readableActivities(scope, optionalActivity(input.activity));
  const category = optionalCategory(input.category);
  if (category) {
    // Le poste désigne ses activités : la recherche passe par l'index (activité, poste, date).
    const owners = activitiesOf(category);
    activities = (activities ?? ACTIVITIES).filter((activity) => owners.includes(activity));
    if (activities.length === 0) return null;
  }
  const kind = input.kind ? oneOf('kind', input.kind, TRANSACTION_KINDS) : undefined;
  const caller = input.caller ? oneOf('caller', input.caller, CALLERS) : undefined;
  let holder: Holder | undefined;
  if (input.holder?.type || input.holder?.id) holder = requireHolder('holder', input.holder);
  let object: { type: string; id: string } | undefined;
  if (input.objectType || input.objectId) {
    if (!input.objectType || !OBJECT_TYPE.test(input.objectType)) {
      throw WalletErrors.invalid('objectType', 'Type d’objet attendu avec objectId.');
    }
    object = { type: input.objectType, id: requireUuid('objectId', input.objectId) };
  }
  return {
    activities,
    ...(category === COMMISSION_DEDUCTED
      ? { category: 'collection' as const, withCommission: true }
      : category
        ? { category }
        : {}),
    ...(kind ? { kind } : {}),
    ...optionalPeriod(input),
    ...(holder ? { holder } : {}),
    ...(object ? { object } : {}),
    ...(caller ? { caller } : {}),
  };
}

/**
 * Historique des transactions, les plus récentes d'abord. Qui n'a que la permission d'une activité ne
 * reçoit que cette activité, quel que soit le filtre envoyé.
 */
export class ListTransactionsUseCase {
  constructor(private readonly deps: FinanceDeps) {}

  async execute(input: {
    page: PageRequest;
    filter: TransactionFilterInput;
  }): Promise<PageResult<FinanceTransaction>> {
    const query = transactionQuery(transactionScope(), input.filter);
    if (!query) return { items: [], nextCursor: null };
    return this.deps.finance.listTransactions(query, input.page);
  }
}

/** Détail d'une transaction ; hors des activités lisibles par l'appelant, elle est introuvable. */
export class GetTransactionUseCase {
  constructor(private readonly deps: FinanceDeps) {}

  async execute(input: {
    transactionId: string;
    activity?: string | undefined;
  }): Promise<FinanceTransactionDetail> {
    const scope = transactionScope();
    const expected = readableActivities(scope, optionalActivity(input.activity));
    const transaction = await this.deps.finance.findTransaction(
      requireUuid('transactionId', input.transactionId),
    );
    if (!transaction || (expected && !expected.includes(transaction.activity))) {
      throw WalletErrors.transactionNotFound();
    }
    return transaction;
  }
}

/**
 * Export CSV d'une période de 93 jours au plus : mêmes filtres, mêmes lignes et même ordre que la
 * liste, rendus par morceaux. Le premier morceau commence par la ligne d'en-tête.
 */
export class ExportTransactionsUseCase {
  constructor(private readonly deps: FinanceDeps) {}

  async execute(input: {
    filter: TransactionFilterInput;
    cursor?: string | undefined;
  }): Promise<{ content: string; nextCursor: string | null; rows: number }> {
    if (!hasPermission(requireUser(), FINANCE_PERMISSIONS.export))
      throw forbidden(FINANCE_PERMISSIONS.export);
    const scope = transactionScope();
    if (!input.filter.from) throw WalletErrors.invalid('from', 'Début de la période obligatoire.');
    if (!input.filter.to) throw WalletErrors.invalid('to', 'Fin de la période obligatoire.');
    const period = optionalPeriod(input.filter);
    if (!period.from || !period.to || exceedsExportLimit({ from: period.from, to: period.to })) {
      throw WalletErrors.invalid('to', `Un export couvre ${EXPORT_MAX_DAYS} jours au plus.`);
    }
    const query = transactionQuery(scope, input.filter);
    const cursor = input.cursor ? requireUuid('cursor', input.cursor) : null;
    const head = cursor ? '' : CSV_BOM + csvHeader();
    if (!query) return { content: head, nextCursor: null, rows: 0 };
    const page = await this.deps.finance.listTransactions(query, { limit: EXPORT_CHUNK_ROWS, cursor });
    return {
      content: head + page.items.map(csvLine).join(''),
      nextCursor: page.nextCursor,
      rows: page.items.length,
    };
  }
}

/** Cas d'usage de la lecture de la finance (ADR-065), reliés aux mêmes dépendances. */
export function createFinanceUseCases(deps: FinanceDeps) {
  return {
    getPlatformWallet: new GetPlatformWalletUseCase(deps),
    listPlatformWalletStatement: new ListPlatformWalletStatementUseCase(deps),
    listTransactions: new ListTransactionsUseCase(deps),
    getTransaction: new GetTransactionUseCase(deps),
    exportTransactions: new ExportTransactionsUseCase(deps),
  };
}

export type FinanceUseCases = ReturnType<typeof createFinanceUseCases>;

/** Jeton d'injection des cas d'usage de la finance (racine de composition). */
export const WALLET_FINANCE_USE_CASES = Symbol('WALLET_FINANCE_USE_CASES');
