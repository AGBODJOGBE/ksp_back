import { AllowedCallers } from '@ksp/platform';
import { walletV1 } from '@ksp/contracts';
import { Controller, Inject } from '@nestjs/common';
import {
  type FinanceTransaction,
  type FinanceTransactionDetail,
  type RevenueLine,
} from '../../application/finance.ports';
import {
  type FinanceUseCases,
  type PlatformWalletView,
  type TransactionFilterInput,
  WALLET_FINANCE_USE_CASES,
} from '../../application/finance.use-cases';
import { parsePage } from '../../application/shared';
import { type PaidObject } from '../../domain/ledger';

const xof = (amount: number) => ({ amount, currency: 'XOF' });
const optionalXof = (amount: number | null) => (amount === null ? undefined : xof(amount));

/** Objet payé, avec le service qui a écrit la transaction. */
function presentObject(caller: string, object: PaidObject | null): walletV1.ObjectReference | undefined {
  return object
    ? { service: caller, objectType: object.type, objectId: object.id, part: object.part ?? '' }
    : undefined;
}

export function presentPlatformWallet(view: PlatformWalletView): walletV1.GetPlatformWalletResponse {
  const funds = view.thirdPartyFunds;
  return {
    from: view.from.toISOString(),
    to: view.to.toISOString(),
    revenue: xof(view.revenue),
    totalRevenue: xof(view.totalRevenue),
    activities: view.activities.map((activity) => ({
      activity: activity.activity,
      amount: xof(activity.amount),
      totalAmount: xof(activity.totalAmount),
      categories: activity.categories.map((category) => ({
        category: category.category,
        amount: xof(category.amount),
        totalAmount: xof(category.totalAmount),
        linesCount: category.linesCount,
      })),
    })),
    revenueAccounts: view.revenueAccounts.map((account) => ({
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
    fundsHeld: xof(view.fundsHeld),
    balanced: view.balanced,
  };
}

export function presentRevenueLine(line: RevenueLine): walletV1.PlatformWalletLine {
  return {
    entryId: line.entryId,
    transactionId: line.transactionId,
    account: line.account,
    activity: line.activity,
    category: line.category,
    kind: line.kind,
    amount: xof(line.amount),
    balanceAfter: xof(line.balanceAfter),
    holder: { ...line.holder },
    object: presentObject(line.caller, line.object),
    description: line.description,
    createdAt: line.createdAt.toISOString(),
  };
}

export function presentFinanceTransaction(
  transaction: FinanceTransaction,
  detail?: Pick<FinanceTransactionDetail, 'entries' | 'reversedByTransactionId'>,
): walletV1.FinanceTransaction {
  return {
    id: transaction.id,
    createdAt: transaction.createdAt.toISOString(),
    kind: transaction.kind,
    activity: transaction.activity,
    category: transaction.category,
    amount: xof(transaction.amount),
    grossAmount: optionalXof(transaction.grossAmount),
    commission: optionalXof(transaction.commission),
    commissionRateBps: transaction.commissionRateBps ?? 0,
    platformRevenue: xof(transaction.platformRevenue),
    holder: { ...transaction.holder },
    object: presentObject(transaction.caller, transaction.object),
    description: transaction.description,
    caller: transaction.caller,
    reference: transaction.reference,
    reversesTransactionId: transaction.reversesTransactionId ?? '',
    actorId: transaction.actorId ?? '',
    payoutId: transaction.payoutId ?? '',
    entries: (detail?.entries ?? []).map((line) => ({ ...line, amount: xof(line.amount) })),
    reversedByTransactionId: detail?.reversedByTransactionId ?? '',
  };
}

const filterOf = (filter: walletV1.TransactionFilter | undefined): TransactionFilterInput => ({
  activity: filter?.activity,
  category: filter?.category,
  kind: filter?.kind,
  from: filter?.from,
  to: filter?.to,
  holder: filter?.holder,
  objectType: filter?.objectType,
  objectId: filter?.objectId,
  caller: filter?.caller,
});

/**
 * Lecture de la finance (ADR-065), gateway seulement : portefeuille de la plateforme et historique
 * des transactions. Les permissions sont revérifiées par les cas d'usage.
 */
@Controller()
@AllowedCallers('gateway')
@walletV1.WalletFinanceServiceControllerMethods()
export class WalletFinanceGrpcController implements walletV1.WalletFinanceServiceController {
  constructor(@Inject(WALLET_FINANCE_USE_CASES) private readonly useCases: FinanceUseCases) {}

  async getPlatformWallet(
    request: walletV1.GetPlatformWalletRequest,
  ): Promise<walletV1.GetPlatformWalletResponse> {
    return presentPlatformWallet(
      await this.useCases.getPlatformWallet.execute({ from: request.from, to: request.to }),
    );
  }

  async listPlatformWalletStatement(
    request: walletV1.ListPlatformWalletStatementRequest,
  ): Promise<walletV1.ListPlatformWalletStatementResponse> {
    const page = await this.useCases.listPlatformWalletStatement.execute({
      page: parsePage(request.page),
      activity: request.activity,
      category: request.category,
      from: request.from,
      to: request.to,
    });
    return { lines: page.items.map(presentRevenueLine), nextCursor: page.nextCursor ?? '' };
  }

  async listTransactions(
    request: walletV1.ListTransactionsRequest,
  ): Promise<walletV1.ListTransactionsResponse> {
    const page = await this.useCases.listTransactions.execute({
      page: parsePage(request.page),
      filter: filterOf(request.filter),
    });
    return {
      transactions: page.items.map((transaction) => presentFinanceTransaction(transaction)),
      nextCursor: page.nextCursor ?? '',
    };
  }

  async getTransaction(request: walletV1.GetTransactionRequest): Promise<walletV1.GetTransactionResponse> {
    const transaction = await this.useCases.getTransaction.execute({
      transactionId: request.transactionId,
      activity: request.activity,
    });
    return { transaction: presentFinanceTransaction(transaction, transaction) };
  }

  async exportTransactions(
    request: walletV1.ExportTransactionsRequest,
  ): Promise<walletV1.ExportTransactionsResponse> {
    const chunk = await this.useCases.exportTransactions.execute({
      filter: filterOf(request.filter),
      cursor: request.cursor,
    });
    return { content: chunk.content, nextCursor: chunk.nextCursor ?? '', rows: chunk.rows };
  }
}
