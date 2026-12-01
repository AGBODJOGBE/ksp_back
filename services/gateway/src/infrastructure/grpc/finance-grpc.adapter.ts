import { type Metadata } from '@grpc/grpc-js';
import { type moneyV1, type walletV1 } from '@ksp/contracts';
import { AppError, type GrpcCaller } from '@ksp/platform';
import { Logger } from '@nestjs/common';
import { type Observable } from 'rxjs';
import { type Json, type Page } from '../../application/common/api.ports';
import {
  type ExportedFile,
  type FinanceApi,
  type FinanceTransactionFilter,
} from '../../application/wallet/finance.ports';
import { toUpstreamError } from './upstream-error';

const malformed = (what: string) =>
  new AppError('INTERNAL', 'GATEWAY_UPSTREAM_ERROR', `Réponse de wallet inattendue (${what}).`);
const orNull = (value: string | undefined): string | null => (value ? value : null);
const xof = (value: moneyV1.Money | undefined) => ({
  amount: Number(value?.amount ?? 0),
  currency: value?.currency || 'XOF',
});
const page = (value: Page): walletV1.Page => ({ limit: value.limit ?? 0, cursor: value.cursor ?? '' });
/** Garde-fou de l'export : au plus ce nombre de morceaux (1 000 transactions chacun). */
const EXPORT_MAX_CHUNKS = 2_000;

function presentObject(value: walletV1.ObjectReference | undefined) {
  return value
    ? {
        service: value.service,
        objectType: value.objectType,
        objectId: value.objectId,
        part: orNull(value.part),
      }
    : null;
}

function presentHolder(value: walletV1.Holder | undefined, what: string) {
  if (!value) throw malformed(what);
  return { type: value.type, id: value.id };
}

/** Portefeuille de la plateforme : gains par activité et par poste, argent de tiers à part. */
export function presentPlatformWallet(value: walletV1.GetPlatformWalletResponse): Json {
  const funds = value.thirdPartyFunds;
  if (!funds) throw malformed('portefeuille de la plateforme');
  return {
    period: { from: value.from, to: value.to },
    revenue: xof(value.revenue),
    totalRevenue: xof(value.totalRevenue),
    activities: value.activities.map((activity) => ({
      activity: activity.activity,
      revenue: xof(activity.amount),
      totalRevenue: xof(activity.totalAmount),
      categories: activity.categories.map((category) => ({
        category: category.category,
        revenue: xof(category.amount),
        totalRevenue: xof(category.totalAmount),
        linesCount: category.linesCount,
      })),
    })),
    revenueAccounts: value.revenueAccounts.map((account) => ({
      account: account.account,
      balance: xof(account.balance),
    })),
    thirdPartyFunds: {
      customerWallets: xof(funds.customerWallets),
      customerWalletsCount: funds.customerWalletsCount,
      owedToCreditors: xof(funds.owedToCreditors),
      creditorsCount: funds.creditorsCount,
      recoveryProvisions: xof(funds.recoveryProvisions),
      payoutsInTransit: xof(funds.payoutsInTransit),
      withdrawalsInTransit: xof(funds.withdrawalsInTransit),
      total: xof(funds.total),
    },
    fundsHeld: xof(value.fundsHeld),
    balanced: value.balanced,
  };
}

export function presentPlatformWalletLine(line: walletV1.PlatformWalletLine): Json {
  return {
    entryId: line.entryId,
    transactionId: line.transactionId,
    account: line.account,
    activity: line.activity,
    category: line.category,
    kind: line.kind,
    amount: xof(line.amount),
    balanceAfter: xof(line.balanceAfter),
    holder: presentHolder(line.holder, 'ligne de produit'),
    object: presentObject(line.object),
    description: line.description,
    createdAt: line.createdAt,
  };
}

/** Transaction vue par la finance ; `detail` : avec ses écritures et son annulation. */
export function presentFinanceTransaction(value: walletV1.FinanceTransaction, detail = false): Json {
  const collection = value.kind === 'collection' || value.kind === 'reversal';
  return {
    id: value.id,
    createdAt: value.createdAt,
    kind: value.kind,
    activity: value.activity,
    category: value.category,
    amount: xof(value.amount),
    grossAmount: collection ? xof(value.grossAmount) : null,
    commission: collection ? xof(value.commission) : null,
    commissionRateBps: collection ? value.commissionRateBps : null,
    platformRevenue: xof(value.platformRevenue),
    holder: presentHolder(value.holder, 'transaction'),
    object: presentObject(value.object),
    description: value.description,
    caller: value.caller,
    reference: value.reference,
    reversesTransactionId: orNull(value.reversesTransactionId),
    actorId: orNull(value.actorId),
    payoutId: orNull(value.payoutId),
    ...(detail
      ? {
          entries: value.entries.map((entry) => ({
            account: entry.account,
            direction: entry.direction,
            amount: xof(entry.amount),
          })),
          reversedByTransactionId: orNull(value.reversedByTransactionId),
        }
      : {}),
  };
}

const filterOf = (filter: FinanceTransactionFilter): walletV1.TransactionFilter => ({
  activity: filter.activity ?? '',
  category: filter.category ?? '',
  kind: filter.kind ?? '',
  from: filter.from ?? '',
  to: filter.to ?? '',
  ...(filter.holder ? { holder: filter.holder } : {}),
  objectType: filter.objectType ?? '',
  objectId: filter.objectId ?? '',
  caller: filter.caller ?? '',
});

/** `2026-11-01T00:00:00Z` → `2026-11-01` (nom du fichier exporté). */
const day = (instant: string) => new Date(instant).toISOString().slice(0, 10);

/**
 * Client gRPC de la lecture de la finance (WalletFinanceService, ADR-065) : lectures rejouables
 * (délai, coupe-circuit, jeton de service). Les permissions de l'appelant voyagent dans le contexte
 * de la requête ; wallet les revérifie.
 */
export class FinanceGrpcAdapter implements FinanceApi {
  private readonly logger = new Logger('FinanceGrpc');

  constructor(
    private readonly client: walletV1.WalletFinanceServiceClient,
    private readonly caller: GrpcCaller,
  ) {}

  async getPlatformWallet(period: { from?: string | undefined; to?: string | undefined }): Promise<Json> {
    const res = await this.read('getPlatformWallet', (m) =>
      this.client.getPlatformWallet({ from: period.from ?? '', to: period.to ?? '' }, m),
    );
    return presentPlatformWallet(res);
  }

  async listPlatformWalletStatement(
    value: Page,
    filter: {
      activity?: string | undefined;
      category?: string | undefined;
      from?: string | undefined;
      to?: string | undefined;
    },
  ): Promise<Json> {
    const res = await this.read('listPlatformWalletStatement', (m) =>
      this.client.listPlatformWalletStatement(
        {
          page: page(value),
          activity: filter.activity ?? '',
          category: filter.category ?? '',
          from: filter.from ?? '',
          to: filter.to ?? '',
        },
        m,
      ),
    );
    return { data: res.lines.map(presentPlatformWalletLine), nextCursor: res.nextCursor || null };
  }

  async listTransactions(value: Page, filter: FinanceTransactionFilter): Promise<Json> {
    const res = await this.read('listTransactions', (m) =>
      this.client.listTransactions({ page: page(value), filter: filterOf(filter) }, m),
    );
    return {
      data: res.transactions.map((transaction) => presentFinanceTransaction(transaction)),
      nextCursor: res.nextCursor || null,
    };
  }

  async getTransaction(transactionId: string, activity?: string): Promise<Json> {
    const res = await this.read('getTransaction', (m) =>
      this.client.getTransaction({ transactionId, activity: activity ?? '' }, m),
    );
    if (!res.transaction) throw malformed('transaction');
    return presentFinanceTransaction(res.transaction, true);
  }

  /** Les morceaux de wallet, demandés l'un après l'autre et mis bout à bout. */
  async exportTransactions(
    filter: FinanceTransactionFilter & { from: string; to: string },
  ): Promise<ExportedFile> {
    const chunks: string[] = [];
    let cursor = '';
    do {
      if (chunks.length >= EXPORT_MAX_CHUNKS) throw malformed('export sans fin');
      const current = cursor;
      const res = await this.read('exportTransactions', (m) =>
        this.client.exportTransactions({ filter: filterOf(filter), cursor: current }, m),
      );
      chunks.push(res.content);
      cursor = res.nextCursor;
    } while (cursor);
    return {
      fileName: `transactions-${day(filter.from)}-${day(filter.to)}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content: chunks.join(''),
    };
  }

  private async read<T>(name: string, invoke: (metadata: Metadata) => Observable<T>): Promise<T> {
    try {
      return await this.caller.call(name, invoke, { idempotent: true });
    } catch (error) {
      const upstream = toUpstreamError('wallet', error);
      if (upstream.code !== (error as AppError)?.code) {
        this.logger.warn(`wallet.${name} : ${(error as AppError)?.code ?? 'erreur'} → ${upstream.code}`);
      }
      throw upstream;
    }
  }
}
