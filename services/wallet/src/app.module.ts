import { billingV1, cleaningV1, identityV1, paymentV1 } from '@ksp/contracts';
import {
  GrpcCaller,
  grpcClientOptions,
  IdentityPermissionCatalog,
  PlatformModule,
  SERVICE_TOKEN_PROVIDER,
  type ServiceTokenProvider,
} from '@ksp/platform';
import { type DynamicModule, Logger, Module } from '@nestjs/common';
import { type ClientGrpc, ClientsModule } from '@nestjs/microservices';
import { createUseCases, WALLET_USE_CASES } from './application/use-cases';
import { HmacPhoneFingerprints } from './infrastructure/security/hmac-phone-fingerprints';
import { type ServiceConfig } from './config';
import { OutboxRelayService } from './infrastructure/messaging/outbox-relay.service';
import { GrpcDebitRecordChecks } from './infrastructure/debits/grpc-debit-record-checks';
import { GrpcPayoutExecutor } from './infrastructure/payment/grpc-payout-executor';
import { GrpcTopUpPayments } from './infrastructure/payment/grpc-top-up-payments';
import { PrismaLedgerStore } from './infrastructure/persistence/prisma-ledger.store';
import { PrismaCreditRequests } from './infrastructure/persistence/prisma-credit-requests';
import { PrismaWithdrawals } from './infrastructure/persistence/prisma-withdrawals';
import { PrismaService } from './infrastructure/prisma/prisma.service';
import {
  DEBIT_RECONCILE_INTERVAL_MS,
  ReconcileDebitsService,
} from './infrastructure/scheduling/reconcile-debits.service';
import { SUBMIT_INTERVAL_MS, SubmitPayoutsService } from './infrastructure/scheduling/submit-payouts.service';
import { SystemClock, UuidV7Generator } from './infrastructure/system/system';
import {
  WalletAccountGrpcController,
  ObligationGrpcController,
  WalletAdminGrpcController,
  WalletGrpcController,
} from './interfaces/grpc/wallet.controllers';
import { PayoutEventsConsumer } from './interfaces/messaging/payout-events.consumer';
import { PrepaidEventsConsumer } from './interfaces/messaging/prepaid-events.consumer';
// --- Finance (ADR-065) ---------------------------------------------------------------------------
import { createFinanceUseCases, WALLET_FINANCE_USE_CASES } from './application/finance.use-cases';
import {
  CATALOG_REGISTRATION_RETRY_MS,
  PERMISSION_CATALOG_REGISTRY,
  PermissionCatalogRegistrationService,
} from './infrastructure/identity/permission-catalog-registration.service';
import { PrismaFinanceLedger } from './infrastructure/persistence/prisma-finance-ledger';
import { WalletFinanceGrpcController } from './interfaces/grpc/wallet-finance.controller';

const PAYMENT_CLIENT = Symbol('PAYMENT_CLIENT');
const CLEANING_CLIENT = Symbol('CLEANING_CLIENT');
const BILLING_CLIENT = Symbol('BILLING_CLIENT');
const IDENTITY_CLIENT = Symbol('IDENTITY_CLIENT');

/** Racine de composition : relie les cas d'usage à leurs adaptateurs. */
@Module({})
export class AppModule {
  static forRoot(config: ServiceConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config),
        ClientsModule.register([
          grpcClientOptions(PAYMENT_CLIENT, 'payment', config.PAYMENT_GRPC_URL),
          grpcClientOptions(CLEANING_CLIENT, 'cleaning', config.CLEANING_GRPC_URL),
          grpcClientOptions(BILLING_CLIENT, 'billing', config.BILLING_GRPC_URL),
          // Finance (ADR-065) : catalogue des permissions déclaré à identity.
          grpcClientOptions(IDENTITY_CLIENT, 'identity', config.IDENTITY_GRPC_URL),
        ]),
      ],
      controllers: [
        WalletGrpcController,
        WalletAccountGrpcController,
        WalletAdminGrpcController,
        ObligationGrpcController,
        // Finance (ADR-065)
        WalletFinanceGrpcController,
      ],
      providers: [
        PrismaService,
        OutboxRelayService,
        PrismaLedgerStore,
        PrismaCreditRequests,
        PrismaWithdrawals,
        PayoutEventsConsumer,
        PrepaidEventsConsumer,
        SubmitPayoutsService,
        { provide: SUBMIT_INTERVAL_MS, useValue: config.WALLET_PAYOUT_SUBMIT_INTERVAL_MS },
        ReconcileDebitsService,
        { provide: DEBIT_RECONCILE_INTERVAL_MS, useValue: config.WALLET_DEBIT_RECONCILE_INTERVAL_MS },
        {
          provide: WALLET_USE_CASES,
          inject: [
            PrismaLedgerStore,
            PrismaCreditRequests,
            PrismaWithdrawals,
            PAYMENT_CLIENT,
            CLEANING_CLIENT,
            BILLING_CLIENT,
            { token: SERVICE_TOKEN_PROVIDER, optional: true },
          ],
          useFactory: (
            store: PrismaLedgerStore,
            creditRequests: PrismaCreditRequests,
            withdrawals: PrismaWithdrawals,
            payment: ClientGrpc,
            cleaning: ClientGrpc,
            billing: ClientGrpc,
            serviceTokens: ServiceTokenProvider | undefined,
          ) => {
            if (!serviceTokens) {
              new Logger('Wallet').warn(
                'Aucun jeton de service : appels vers payment non authentifiés (développement uniquement).',
              );
            }
            const callerOf = (target: string) =>
              new GrpcCaller({ target, ...(serviceTokens ? { serviceTokenProvider: serviceTokens } : {}) });
            const caller = callerOf('payment');
            return createUseCases({
              ledger: store,
              payouts: store,
              withdrawals,
              executor: new GrpcPayoutExecutor(
                payment.getService<paymentV1.PayoutServiceClient>(paymentV1.PAYOUT_SERVICE_NAME),
                caller,
              ),
              topUps: new GrpcTopUpPayments(
                payment.getService<paymentV1.TopUpPaymentServiceClient>(
                  paymentV1.TOP_UP_PAYMENT_SERVICE_NAME,
                ),
                caller,
              ),
              fingerprints: new HmacPhoneFingerprints(config.WALLET_PHONE_HASH_SECRET),
              settings: {
                ledgerCallers: config.WALLET_LEDGER_CALLERS,
                debitCallers: config.WALLET_DEBIT_CALLERS,
                creditCallers: config.WALLET_CREDIT_CALLERS,
                topUpMin: config.WALLET_TOP_UP_MIN,
                topUpMax: config.WALLET_TOP_UP_MAX,
                manualRefundMax: config.WALLET_MANUAL_REFUND_MAX,
                creditApprovalThreshold: config.WALLET_CREDIT_APPROVAL_THRESHOLD,
                debitCheckDelayMinutes: config.WALLET_DEBIT_CHECK_DELAY_MINUTES,
              },
              creditRequests,
              debitChecks: new GrpcDebitRecordChecks(
                {
                  client: cleaning.getService<cleaningV1.WalletDebitCheckServiceClient>(
                    cleaningV1.WALLET_DEBIT_CHECK_SERVICE_NAME,
                  ),
                  caller: callerOf('cleaning'),
                },
                {
                  client: billing.getService<billingV1.WalletDebitCheckServiceClient>(
                    billingV1.WALLET_DEBIT_CHECK_SERVICE_NAME,
                  ),
                  caller: callerOf('billing'),
                },
              ),
              clock: new SystemClock(),
              ids: new UuidV7Generator(),
            });
          },
        },
        // --- Finance (ADR-065) : lecture du grand livre par activité et par poste, et catalogue des
        // permissions déclaré à identity au démarrage ---------------------------------------------
        PrismaFinanceLedger,
        {
          provide: WALLET_FINANCE_USE_CASES,
          inject: [PrismaFinanceLedger],
          useFactory: (finance: PrismaFinanceLedger) =>
            createFinanceUseCases({ finance, clock: new SystemClock() }),
        },
        {
          provide: PERMISSION_CATALOG_REGISTRY,
          inject: [IDENTITY_CLIENT, { token: SERVICE_TOKEN_PROVIDER, optional: true }],
          useFactory: (identityGrpc: ClientGrpc, serviceTokens: ServiceTokenProvider | undefined) =>
            new IdentityPermissionCatalog(
              identityGrpc.getService<identityV1.IdentityServiceClient>(identityV1.IDENTITY_SERVICE_NAME),
              new GrpcCaller({
                target: 'identity',
                ...(serviceTokens ? { serviceTokenProvider: serviceTokens } : {}),
              }),
            ),
        },
        { provide: CATALOG_REGISTRATION_RETRY_MS, useValue: config.WALLET_CATALOG_REGISTRATION_RETRY_MS },
        PermissionCatalogRegistrationService,
      ],
    };
  }
}
