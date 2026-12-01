/** Jetons d'injection partagés par la racine de composition et les adaptateurs. */
export const CLOCK = Symbol('CLOCK');
export const JWKS_SOURCE = Symbol('JWKS_SOURCE');
export const RATE_LIMITER = Symbol('RATE_LIMITER');
export const IDENTITY_GRPC_CLIENT = Symbol('IDENTITY_GRPC_CLIENT');
export const CLEANING_GRPC_CLIENT = Symbol('CLEANING_GRPC_CLIENT');
export const CLEANING_API = Symbol('CLEANING_API');
export const BILLING_GRPC_CLIENT = Symbol('BILLING_GRPC_CLIENT');
export const BILLING_API = Symbol('BILLING_API');
export const ORGANIZATIONS_API = Symbol('ORGANIZATIONS_API');
export const ACCOUNT_ADMIN_API = Symbol('ACCOUNT_ADMIN_API');
export const PAYMENT_GRPC_CLIENT = Symbol('PAYMENT_GRPC_CLIENT');
export const PAYMENT_API = Symbol('PAYMENT_API');
/** Route de simulation des paiements ouverte (hors production, ADR-031). */
export const PAYMENT_SIMULATION_ROUTE = Symbol('PAYMENT_SIMULATION_ROUTE');
export const NOTIFICATION_GRPC_CLIENT = Symbol('NOTIFICATION_GRPC_CLIENT');
export const NOTIFICATION_API = Symbol('NOTIFICATION_API');
export const FILE_GRPC_CLIENT = Symbol('FILE_GRPC_CLIENT');
export const FILE_API = Symbol('FILE_API');
export const WALLET_GRPC_CLIENT = Symbol('WALLET_GRPC_CLIENT');
export const WALLET_API = Symbol('WALLET_API');
export const DOCUMENT_GRPC_CLIENT = Symbol('DOCUMENT_GRPC_CLIENT');
export const DOCUMENT_API = Symbol('DOCUMENT_API');
export const RECOVERY_GRPC_CLIENT = Symbol('RECOVERY_GRPC_CLIENT');
export const RECOVERY_API = Symbol('RECOVERY_API');
// Fiche client
export const CUSTOMERS_API = Symbol('CUSTOMERS_API');
// Finance (ADR-065) : lecture de la finance de wallet.
export const FINANCE_API = Symbol('FINANCE_API');
