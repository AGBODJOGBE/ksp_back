import { walletV1 } from '@ksp/contracts';
import {
  currentContext,
  GrpcContextInterceptor,
  GrpcExceptionFilter,
  grpcServerOptions,
  type RequestContext,
  ServiceTokenVerifier,
} from '@ksp/platform';
import { Controller, Inject, type INestMicroservice, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions } from '@nestjs/microservices';
import { createLocalJWKSet } from 'jose';
import { freePort, type TestKeys } from './harness';

/**
 * Service wallet simulé pour les tests de la gateway : implémente WalletAccountService et
 * WalletAdminService générés depuis wallet.proto, vérifie le jeton de service comme le vrai service.
 */
export const HOLDER_ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0a01';
const xof = (amount: number) => ({ amount, currency: 'XOF' });

export const protoWallet: walletV1.Wallet = {
  holder: { type: 'organization', id: HOLDER_ID },
  balance: xof(8750),
  payoutsInProgress: xof(21875),
  totalCollected: xof(30625),
  totalPaidOut: xof(0),
  lastEntryAt: '2026-11-07T10:05:00.000Z',
  prepaid: {
    holder: { type: 'organization', id: HOLDER_ID },
    balance: xof(5000),
    lastEntryAt: '2026-11-08T09:00:00.000Z',
  },
};

/** Paiement de l'acompte d'une mission depuis le portefeuille prépayé (ADR-046). */
export const protoPrepaidLine: walletV1.StatementLine = {
  transactionId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7010',
  kind: 'service_payment',
  direction: 'debit',
  amount: xof(15000),
  balanceAfter: xof(5000),
  reference: 'debit:0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d1000:deposit:cle-0001',
  description: 'Nettoyage de maison — acompte',
  grossAmount: undefined,
  commission: undefined,
  commissionRateBps: 0,
  payoutId: '',
  payoutStatus: '',
  reversesTransactionId: '',
  createdAt: '2026-11-08T09:00:00.000Z',
  account: 'prepaid',
  object: {
    service: 'cleaning',
    objectType: 'cleaning_mission',
    objectId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d1000',
    part: 'deposit',
  },
};

export const protoStatement: walletV1.StatementPage = {
  lines: [
    {
      transactionId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7002',
      kind: 'payout',
      direction: 'debit',
      amount: xof(21875),
      balanceAfter: xof(8750),
      reference: 'payout:0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7001',
      description: 'Reversement Mobile Money',
      grossAmount: undefined,
      commission: undefined,
      commissionRateBps: 0,
      payoutId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7001',
      payoutStatus: 'submitted',
      reversesTransactionId: '',
      createdAt: '2026-11-07T10:05:00.000Z',
      account: 'collections',
      object: undefined,
    },
    {
      transactionId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7000',
      kind: 'collection',
      direction: 'credit',
      amount: xof(21875),
      balanceAfter: xof(30625),
      reference: 'payment:0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d5002',
      description: 'Échéance 2 sur 6',
      grossAmount: xof(25000),
      commission: xof(3125),
      commissionRateBps: 1250,
      payoutId: '',
      payoutStatus: '',
      reversesTransactionId: '',
      createdAt: '2026-11-07T10:00:00.000Z',
      account: 'collections',
      object: undefined,
    },
  ],
  nextCursor: '',
};

export const protoWalletPayout: walletV1.WalletPayout = {
  id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7001',
  holder: { type: 'organization', id: HOLDER_ID },
  amount: xof(21875),
  status: 'submitted',
  paymentPayoutId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d6001',
  beneficiaryOperator: 'mtn',
  beneficiaryPhoneMasked: '+229 •• •• 45',
  holdTransactionId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7002',
  settlementTransactionId: '',
  createdAt: '2026-11-07T10:05:00.000Z',
  updatedAt: '2026-11-07T10:05:01.000Z',
  completedAt: '',
  failedAt: '',
};

/** Demande de crédit manuel en attente d'une seconde validation (ADR-048). */
export const CREDIT_REQUEST_ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7c01';
export const protoCreditRequest: walletV1.ManualCreditRequest = {
  id: CREDIT_REQUEST_ID,
  holder: { type: 'organization', id: HOLDER_ID },
  kind: 'refund',
  amount: xof(60000),
  reason: 'Prestation annulée, remboursement accordé',
  paymentId: '',
  status: 'pending_approval',
  requestedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d01',
  requestedAt: '2026-11-08T10:30:00.000Z',
  approvedBy: '',
  approvedAt: '',
  transactionId: '',
};

type Method =
  | keyof walletV1.WalletAccountServiceController
  | keyof walletV1.WalletAdminServiceController
  | keyof walletV1.WalletFinanceServiceController;
/** Retrait demandé par le titulaire, montant retenu (R-WL-04). */
export const protoWithdrawal: walletV1.Withdrawal = {
  id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7d01',
  holder: { type: 'user', id: HOLDER_ID },
  amount: xof(15000),
  status: 'requested',
  beneficiaryOperator: 'mtn',
  beneficiaryPhoneMasked: '+229********45',
  requestedBy: HOLDER_ID,
  requestedAt: '2026-11-20T09:00:00.000Z',
  processedBy: '',
  processedAt: '',
  processingNote: '',
  approvedBy: '',
  approvedAt: '',
  rejectedBy: '',
  rejectedAt: '',
  rejectionReason: '',
  paymentPayoutId: '',
  holdTransactionId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7013',
  settlementTransactionId: '',
  completedAt: '',
  failedAt: '',
};

const ACCOUNT_METHODS: readonly Method[] = [
  'getMyWallet',
  'listMyStatement',
  'listMyPayouts',
  'createTopUp',
  'requestWithdrawal',
  'listMyWithdrawals',
];

/** Lecture de la finance (WalletFinanceService, ADR-065). */
const FINANCE_METHODS: readonly Method[] = [
  'getPlatformWallet',
  'listPlatformWalletStatement',
  'listTransactions',
  'getTransaction',
  'exportTransactions',
];

export const FINANCE_TRANSACTION_ID = '0193a1e2-11a9-7c44-9d55-6e7f8a9b0c1d';
/** Encaissement du Recouvrement, commission retenue. */
export const protoFinanceTransaction: walletV1.FinanceTransaction = {
  id: FINANCE_TRANSACTION_ID,
  createdAt: '2026-11-27T08:57:03.120Z',
  kind: 'collection',
  activity: 'recovery',
  category: 'collection',
  amount: xof(21875),
  grossAmount: xof(25000),
  commission: xof(3125),
  commissionRateBps: 1250,
  platformRevenue: xof(3125),
  holder: { type: 'organization', id: HOLDER_ID },
  object: undefined,
  description: 'Échéance 2/6',
  caller: 'recovery',
  reference: 'payment:0193a1e2-0f00-7a00-8b00-000000000042',
  reversesTransactionId: '',
  actorId: '',
  payoutId: '',
  entries: [],
  reversedByTransactionId: '',
};
/** Séance du Nettoyage payée par un particulier. */
export const protoCleaningTransaction: walletV1.FinanceTransaction = {
  ...protoFinanceTransaction,
  id: '0193a1f0-5b7c-7d3e-9f4a-6b7c8d9e0f21',
  kind: 'service_payment',
  activity: 'cleaning',
  category: 'session',
  amount: xof(15000),
  grossAmount: undefined,
  commission: undefined,
  commissionRateBps: 0,
  platformRevenue: xof(15000),
  holder: { type: 'user', id: HOLDER_ID },
  object: {
    service: 'cleaning',
    objectType: 'cleaning_session',
    objectId: '0193a1ee-2c4d-7e5f-8a6b-7c8d9e0f1a2b',
    part: '',
  },
  description: 'Nettoyage — séance 3/15',
  caller: 'cleaning',
  reference: 'cleaning_session:0193a1ee-2c4d-7e5f-8a6b-7c8d9e0f1a2b',
  actorId: HOLDER_ID,
};
export const CSV_HEADER =
  'date;transaction;sorte;activite;poste;montant;brut;commission;produit_ksp;titulaire_type;titulaire;' +
  'objet_type;objet;objet_part;appelant;reference;libelle;annule;auteur';
/** Ligne CSV de l'encaissement ci-dessus. */
export const CSV_LINE =
  `2026-11-27T08:57:03.120Z;${FINANCE_TRANSACTION_ID};collection;recovery;collection;21875;25000;3125;3125;` +
  `organization;${HOLDER_ID};;;;recovery;payment:0193a1e2-0f00-7a00-8b00-000000000042;Échéance 2/6;;`;

const DEFAULTS: Record<Method, () => unknown> = {
  getPlatformWallet: (): walletV1.GetPlatformWalletResponse => ({
    from: '2026-10-31T23:00:00.000Z',
    to: '2026-11-27T10:15:00.000Z',
    revenue: xof(18125),
    totalRevenue: xof(18125),
    activities: [
      {
        activity: 'cleaning',
        amount: xof(15000),
        totalAmount: xof(15000),
        categories: [{ category: 'session', amount: xof(15000), totalAmount: xof(15000), linesCount: 1 }],
      },
      {
        activity: 'recovery',
        amount: xof(3125),
        totalAmount: xof(3125),
        categories: [
          { category: 'commission_deducted', amount: xof(3125), totalAmount: xof(3125), linesCount: 1 },
        ],
      },
    ],
    revenueAccounts: [
      { account: 'ksp:service_revenue', balance: xof(15000) },
      { account: 'ksp:commission', balance: xof(3125) },
    ],
    thirdPartyFunds: {
      customerWallets: xof(5000),
      customerWalletsCount: 1,
      owedToCreditors: xof(21875),
      creditorsCount: 1,
      recoveryProvisions: xof(7000),
      payoutsInTransit: xof(0),
      withdrawalsInTransit: xof(0),
      total: xof(33875),
    },
    fundsHeld: xof(52000),
    balanced: true,
  }),
  listPlatformWalletStatement: (): walletV1.ListPlatformWalletStatementResponse => ({
    lines: [
      {
        entryId: '0193a1f0-5b7d-7a11-8c22-3d4e5f6a7b8c',
        transactionId: protoCleaningTransaction.id,
        account: 'ksp:service_revenue',
        activity: 'cleaning',
        category: 'session',
        kind: 'service_payment',
        amount: xof(15000),
        balanceAfter: xof(15000),
        holder: { type: 'user', id: HOLDER_ID },
        object: protoCleaningTransaction.object,
        description: 'Nettoyage — séance 3/15',
        createdAt: '2026-11-27T09:12:44.512Z',
      },
      {
        entryId: '0193a1e2-11aa-7b22-8c33-4d5e6f7a8b9c',
        transactionId: FINANCE_TRANSACTION_ID,
        account: 'ksp:commission',
        activity: 'recovery',
        category: 'commission_deducted',
        kind: 'collection',
        amount: xof(3125),
        balanceAfter: xof(3125),
        holder: { type: 'organization', id: HOLDER_ID },
        object: undefined,
        description: 'Échéance 2/6',
        createdAt: '2026-11-27T08:57:03.120Z',
      },
    ],
    nextCursor: '',
  }),
  listTransactions: (): walletV1.ListTransactionsResponse => ({
    transactions: [protoCleaningTransaction, protoFinanceTransaction],
    nextCursor: FINANCE_TRANSACTION_ID,
  }),
  getTransaction: (): walletV1.GetTransactionResponse => ({
    transaction: {
      ...protoFinanceTransaction,
      entries: [
        { account: 'ksp:collections', direction: 'debit', amount: xof(25000) },
        { account: `holder:organization:${HOLDER_ID}`, direction: 'credit', amount: xof(21875) },
        { account: 'ksp:commission', direction: 'credit', amount: xof(3125) },
      ],
    },
  }),
  exportTransactions: (): walletV1.ExportTransactionsResponse => ({
    content: `\uFEFF${CSV_HEADER}\r\n${CSV_LINE}\r\n`,
    nextCursor: '',
    rows: 1,
  }),
  getMyWallet: () => ({ wallet: protoWallet, topUpLimits: { min: xof(500), max: xof(1000000) } }),
  listMyStatement: () => ({ statement: protoStatement }),
  createTopUp: () => ({
    topUp: {
      paymentId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d5009',
      holder: { type: 'organization', id: HOLDER_ID },
      amount: xof(20000),
      status: 'pending',
      checkoutUrl: 'https://process.fedapay.com/tok9',
      expiresAt: '2026-11-08T09:30:00.000Z',
    },
    created: true,
  }),
  creditPrepaidWallet: () => ({
    transaction: {
      id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7011',
      kind: 'refund',
      reference: 'credit:cle-0192f1c4-0001',
      holder: { type: 'organization', id: HOLDER_ID },
      amount: xof(5000),
      grossAmount: undefined,
      commission: undefined,
      commissionRateBps: 0,
      description: 'Passage du 3 novembre non effectué',
      reversesTransactionId: '',
      createdAt: '2026-11-08T10:00:00.000Z',
      entries: [],
      object: undefined,
    },
    wallet: {
      holder: { type: 'organization', id: HOLDER_ID },
      balance: xof(10000),
      lastEntryAt: '2026-11-08T10:00:00.000Z',
    },
    created: true,
  }),
  listManualCreditRequests: () => ({ requests: [protoCreditRequest], nextCursor: '' }),
  approveManualCredit: () => ({
    transaction: {
      id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7012',
      kind: 'refund',
      reference: 'credit:cle-0192f1c4-0002',
      holder: { type: 'organization', id: HOLDER_ID },
      amount: xof(60000),
      grossAmount: undefined,
      commission: undefined,
      commissionRateBps: 0,
      description: 'Prestation annulée, remboursement accordé',
      reversesTransactionId: '',
      createdAt: '2026-11-08T11:00:00.000Z',
      entries: [],
      object: undefined,
    },
    wallet: {
      holder: { type: 'organization', id: HOLDER_ID },
      balance: xof(70000),
      lastEntryAt: '2026-11-08T11:00:00.000Z',
    },
    request: {
      ...protoCreditRequest,
      status: 'approved',
      approvedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d02',
      approvedAt: '2026-11-08T11:00:00.000Z',
      transactionId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7012',
    },
    created: true,
  }),
  listMyPayouts: () => ({ payouts: [protoWalletPayout], nextCursor: '' }),
  getHolderWallet: () => ({ wallet: protoWallet }),
  listHolderStatement: () => ({ statement: protoStatement }),
  listWalletPayouts: () => ({ payouts: [protoWalletPayout], nextCursor: protoWalletPayout.id }),
  getLedgerOverview: () => ({
    internalAccounts: [
      { account: 'ksp:collections', balance: xof(33750) },
      { account: 'ksp:commission', balance: xof(3125) },
      { account: 'ksp:payouts_in_transit', balance: xof(21875) },
      // Provisions du recouvrement (ADR-060, point 10) : rendues hors de internalAccounts.
      { account: 'ksp:recovery_provisions', balance: xof(7000) },
      // Retraits en cours (R-WL-04) : rendus dans withdrawalsInTransit.
      { account: 'ksp:prepaid_withdrawals_in_transit', balance: xof(15000) },
    ],
    owedToHolders: xof(8750),
    holdersCount: 1,
    owedToCustomers: xof(5000),
    customersCount: 1,
  }),
  // Retraits vers Mobile Money (R-WL-04) et refus d'une demande de crédit (v2).
  requestWithdrawal: () => ({
    withdrawal: protoWithdrawal,
    wallet: {
      holder: { type: 'user', id: HOLDER_ID },
      balance: xof(5000),
      lastEntryAt: '2026-11-20T09:00:00.000Z',
      withdrawalsInProgress: xof(15000),
    },
    created: true,
  }),
  listMyWithdrawals: () => ({ withdrawals: [protoWithdrawal], nextCursor: '' }),
  rejectManualCredit: () => ({
    request: {
      ...protoCreditRequest,
      status: 'rejected',
      rejectedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d02',
      rejectedAt: '2026-11-20T10:00:00.000Z',
      rejectionReason: 'Reçu illisible',
    },
  }),
  listWithdrawals: () => ({ withdrawals: [protoWithdrawal], nextCursor: protoWithdrawal.id }),
  processWithdrawal: () => ({
    withdrawal: {
      ...protoWithdrawal,
      status: 'awaiting_approval',
      processedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d01',
      processedAt: '2026-11-20T10:00:00.000Z',
      processingNote: 'Titulaire vérifié par appel',
    },
  }),
  approveWithdrawal: () => ({
    withdrawal: {
      ...protoWithdrawal,
      status: 'submitted',
      processedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d01',
      processedAt: '2026-11-20T10:00:00.000Z',
      processingNote: 'Titulaire vérifié par appel',
      approvedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d02',
      approvedAt: '2026-11-20T10:05:00.000Z',
      paymentPayoutId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d6001',
    },
  }),
  rejectWithdrawal: () => ({
    withdrawal: {
      ...protoWithdrawal,
      status: 'rejected',
      rejectedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0d02',
      rejectedAt: '2026-11-20T10:00:00.000Z',
      rejectionReason: 'Numéro au nom d’un tiers',
    },
    wallet: {
      holder: { type: 'user', id: HOLDER_ID },
      balance: xof(20000),
      lastEntryAt: '2026-11-20T10:00:00.000Z',
    },
  }),
};

export class WalletStub {
  readonly calls: {
    method: Method;
    request: Record<string, unknown>;
    context: RequestContext | undefined;
  }[] = [];
  private readonly overrides = new Map<Method, (request: Record<string, unknown>) => Promise<unknown>>();

  on(method: Method, handler: (request: Record<string, unknown>) => Promise<unknown>): void {
    this.overrides.set(method, handler);
  }

  reset(): void {
    this.overrides.clear();
    this.calls.length = 0;
  }

  last(method: Method) {
    return this.calls.filter((call) => call.method === method).at(-1);
  }

  async handle(method: Method, request: object): Promise<never> {
    this.calls.push({ method, request: { ...request }, context: currentContext() });
    const override = this.overrides.get(method);
    return (override ? await override({ ...request }) : DEFAULTS[method]()) as never;
  }
}

const STUB = Symbol('WALLET_STUB');

function stubController(methods: readonly Method[], decorate: () => ClassDecorator) {
  @Controller()
  class StubController {
    constructor(@Inject(STUB) readonly stub: WalletStub) {}
  }
  for (const method of methods) {
    Object.defineProperty(StubController.prototype, method, {
      value(this: StubController, request: object) {
        return this.stub.handle(method, request);
      },
    });
  }
  decorate()(StubController);
  return StubController;
}

export interface WalletServer {
  stub: WalletStub;
  url: string;
  close(): Promise<void>;
}

export async function startWalletStub(keys: TestKeys): Promise<WalletServer> {
  const stub = new WalletStub();
  const all = Object.keys(DEFAULTS) as Method[];

  @Module({
    controllers: [
      stubController(ACCOUNT_METHODS, walletV1.WalletAccountServiceControllerMethods),
      stubController(
        all.filter((method) => !ACCOUNT_METHODS.includes(method) && !FINANCE_METHODS.includes(method)),
        walletV1.WalletAdminServiceControllerMethods,
      ),
      stubController(FINANCE_METHODS, walletV1.WalletFinanceServiceControllerMethods),
    ],
    providers: [{ provide: STUB, useValue: stub }],
  })
  class StubModule {}

  const port = await freePort();
  const app: INestMicroservice = await NestFactory.createMicroservice<MicroserviceOptions>(StubModule, {
    ...grpcServerOptions(['wallet'], port),
    logger: false,
  });
  app.useGlobalFilters(new GrpcExceptionFilter());
  app.useGlobalInterceptors(
    new GrpcContextInterceptor(
      new ServiceTokenVerifier({
        audience: 'wallet',
        issuer: 'ksp-identity',
        keys: createLocalJWKSet(keys.serviceJwks),
      }),
    ),
  );
  await app.listen();
  return { stub, url: `127.0.0.1:${port}`, close: () => app.close() };
}
