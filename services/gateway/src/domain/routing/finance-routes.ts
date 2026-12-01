import { BACKOFFICE_MFA_SECONDS } from '../access/mfa-age';
import { type RouteDefinition } from './route-manifest';

const FINANCE = 'ksp.wallet.v1.WalletFinanceService';

/** Lecture gardée par une permission (seule condition d'accès), double authentification du back-office. */
const read = (permission: string) =>
  ({ level: 'authenticated', permission, recentMfaSeconds: BACKOFFICE_MFA_SECONDS }) as const;

/**
 * Routes de lecture de la finance (ADR-065) : portefeuille de la plateforme et historique des
 * transactions, gardés par permission (catalogue de wallet, ADR-057) et non par rôle. Les routes par
 * métier appellent les mêmes méthodes gRPC que les routes de la finance, sous la permission de leur
 * activité ; wallet revérifie et force le filtre.
 */
export const FINANCE_ROUTES = [
  {
    operationId: 'getPlatformWallet',
    method: 'GET',
    path: '/api/v1/admin/finance/platform-wallet',
    grpc: `${FINANCE}/GetPlatformWallet`,
    access: read('wallet.platform_wallet.read'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    operationId: 'listPlatformWalletStatement',
    method: 'GET',
    path: '/api/v1/admin/finance/platform-wallet/statement',
    grpc: `${FINANCE}/ListPlatformWalletStatement`,
    access: read('wallet.platform_wallet.read'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    operationId: 'listFinanceTransactions',
    method: 'GET',
    path: '/api/v1/admin/finance/transactions',
    grpc: `${FINANCE}/ListTransactions`,
    access: read('wallet.transactions.read'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    // Déclarée avant le détail : « export » n'est pas un identifiant de transaction.
    operationId: 'exportFinanceTransactions',
    method: 'GET',
    path: '/api/v1/admin/finance/transactions/export',
    grpc: `${FINANCE}/ExportTransactions`,
    access: read('wallet.transactions.export'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    operationId: 'getFinanceTransaction',
    method: 'GET',
    path: '/api/v1/admin/finance/transactions/{id}',
    grpc: `${FINANCE}/GetTransaction`,
    access: read('wallet.transactions.read'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  // Une activité à la fois : même appel, permission de l'activité.
  {
    operationId: 'listCleaningFinanceTransactions',
    method: 'GET',
    path: '/api/v1/admin/finance/cleaning/transactions',
    grpc: `${FINANCE}/ListTransactions`,
    access: read('wallet.transactions.read_cleaning'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
    aliasOf: 'listFinanceTransactions',
  },
  {
    operationId: 'getCleaningFinanceTransaction',
    method: 'GET',
    path: '/api/v1/admin/finance/cleaning/transactions/{id}',
    grpc: `${FINANCE}/GetTransaction`,
    access: read('wallet.transactions.read_cleaning'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
    aliasOf: 'getFinanceTransaction',
  },
  {
    operationId: 'listRecoveryFinanceTransactions',
    method: 'GET',
    path: '/api/v1/admin/finance/recovery/transactions',
    grpc: `${FINANCE}/ListTransactions`,
    access: read('wallet.transactions.read_recovery'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
    aliasOf: 'listFinanceTransactions',
  },
  {
    operationId: 'getRecoveryFinanceTransaction',
    method: 'GET',
    path: '/api/v1/admin/finance/recovery/transactions/{id}',
    grpc: `${FINANCE}/GetTransaction`,
    access: read('wallet.transactions.read_recovery'),
    rateLimit: 'authenticated',
    requiresKnownClient: false,
    aliasOf: 'getFinanceTransaction',
  },
] as const satisfies readonly RouteDefinition[];
