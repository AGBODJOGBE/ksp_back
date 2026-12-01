import { type RateLimitCategory } from '../rate-limit/rate-limits';
import { ACCOUNT_ROUTES } from './account-routes';
import { BILLING_ROUTES } from './billing-routes';
import { CLEANING_ROUTES } from './cleaning-routes';
import { NOTIFICATION_ROUTES } from './notification-routes';
import { DOCUMENT_ROUTES } from './document-routes';
import { FINANCE_ROUTES } from './finance-routes';
import { FILE_ROUTES } from './file-routes';
import { ORGANIZATION_ROUTES } from './organization-routes';
import { PAYMENT_ROUTES } from './payment-routes';
import { RECOVERY_ROUTES } from './recovery-routes';
import { WALLET_ROUTES } from './wallet-routes';
// Fiche client
import { CUSTOMER_ROUTES } from './customer-routes';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Niveau d'accès d'une route (extension x-ksp-access du contrat OpenAPI). */
export type AccessLevel = 'public' | 'refresh_token' | 'mfa_token' | 'authenticated';

/** Exigence d'accès d'une route (UC-GW-03). Le service appelé revérifie toujours ses propres droits. */
export interface AccessRequirement {
  level: AccessLevel;
  /** Au moins un de ces rôles est exigé. */
  anyRole?: readonly string[];
  /**
   * Permission exigée (extension x-ksp-permission, RBAC dynamique : cahier des charges Nettoyage v2,
   * R-RB-01 à R-RB-03 ; ADR-057) : présente dans les permissions du jeton, valables partout ou dans
   * au moins une commune. Seule condition d'accès de la route, jamais avec anyRole.
   */
  permission?: string;
  /** Double authentification datant de moins de ce nombre de secondes. */
  recentMfaSeconds?: number;
  /**
   * Accepte la session restreinte d'un compte en cours de suppression (extension
   * x-ksp-pending-deletion, ADR-036) ; toute autre route la refuse.
   */
  allowsPendingDeletion?: boolean;
}

/** Une ligne du manifeste de routage (cahier des charges Gateway, partie 5). */
export interface RouteDefinition {
  operationId: string;
  method: HttpMethod;
  path: string;
  /** Appel exécuté, sous la forme <paquet>.<Service>/<Méthode> (extension x-ksp-grpc). */
  grpc: string;
  access: AccessRequirement;
  rateLimit: RateLimitCategory;
  /** Route d'authentification : le type de client (web, mobile, back-office) doit être reconnu. */
  requiresKnownClient: boolean;
  /**
   * En-tête Idempotency-Key transmis au service : obligatoire (écriture sensible), ou facultatif
   * quand la route existait déjà sans lui (ajout sans rupture pour les fronts branchés).
   */
  idempotencyKey?: 'required' | 'optional';
  /**
   * Profil complet exigé (extension x-ksp-requires-complete-profile, R-CP-02) : la gateway le vérifie
   * auprès d'identity avant d'appeler le service.
   */
  requiresCompleteProfile?: boolean;
  /** Création (201, corps : la ressource créée) ou réponse sans corps (204) ; 200 sinon. */
  successStatus?: 201 | 204;
  /** Route alias : même appel gRPC que cette autre route, sous un autre chemin et un autre accès. */
  aliasOf?: string;
}

const IDENTITY_AUTH = 'ksp.identity.v1.AuthService';
const IDENTITY_ACCOUNT = 'ksp.identity.v1.AccountService';

/**
 * Manifeste de routage versionné avec le code : une route absente d'ici n'existe pas.
 * Il reprend les extensions x-ksp-* du contrat contracts/openapi/ksp-api.v1.yaml, et un test
 * vérifie que les deux restent identiques.
 */
export const ROUTE_MANIFEST = [
  {
    operationId: 'requestOtp',
    method: 'POST',
    path: '/api/v1/identity/otp/request',
    grpc: `${IDENTITY_AUTH}/RequestOtp`,
    access: { level: 'public' },
    rateLimit: 'otp_request',
    requiresKnownClient: true,
  },
  {
    operationId: 'verifyOtp',
    method: 'POST',
    path: '/api/v1/identity/otp/verify',
    grpc: `${IDENTITY_AUTH}/VerifyOtp`,
    access: { level: 'public' },
    rateLimit: 'otp_verify',
    requiresKnownClient: true,
  },
  {
    // Jeton de double authentification dans le corps : identity le vérifie (UC-ID-09).
    operationId: 'enrollTotp',
    method: 'POST',
    path: '/api/v1/identity/mfa/totp/enroll',
    grpc: `${IDENTITY_AUTH}/EnrollTotp`,
    access: { level: 'mfa_token' },
    rateLimit: 'mfa_verify',
    requiresKnownClient: true,
  },
  {
    operationId: 'confirmTotp',
    method: 'POST',
    path: '/api/v1/identity/mfa/totp/confirm',
    grpc: `${IDENTITY_AUTH}/ConfirmTotp`,
    access: { level: 'mfa_token' },
    rateLimit: 'mfa_verify',
    requiresKnownClient: true,
  },
  {
    operationId: 'verifyMfa',
    method: 'POST',
    path: '/api/v1/identity/mfa/verify',
    grpc: `${IDENTITY_AUTH}/VerifyMfa`,
    access: { level: 'mfa_token' },
    rateLimit: 'mfa_verify',
    requiresKnownClient: true,
  },
  {
    operationId: 'refreshSession',
    method: 'POST',
    path: '/api/v1/identity/token/refresh',
    grpc: `${IDENTITY_AUTH}/RefreshSession`,
    access: { level: 'refresh_token' },
    rateLimit: 'refresh',
    requiresKnownClient: true,
  },
  {
    operationId: 'logout',
    method: 'POST',
    path: '/api/v1/identity/logout',
    grpc: `${IDENTITY_AUTH}/Logout`,
    access: { level: 'authenticated', allowsPendingDeletion: true },
    rateLimit: 'authenticated',
    requiresKnownClient: true,
  },
  {
    operationId: 'getMe',
    method: 'GET',
    path: '/api/v1/identity/me',
    grpc: `${IDENTITY_ACCOUNT}/GetMe`,
    access: { level: 'authenticated', allowsPendingDeletion: true },
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    operationId: 'updateMe',
    method: 'PATCH',
    path: '/api/v1/identity/me',
    grpc: `${IDENTITY_ACCOUNT}/UpdateMe`,
    access: { level: 'authenticated' },
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    // Code envoyé par e-mail à la nouvelle adresse ; elle n'est enregistrée qu'à la confirmation.
    operationId: 'changeEmail',
    method: 'PUT',
    path: '/api/v1/identity/me/email',
    grpc: `${IDENTITY_ACCOUNT}/ChangeEmail`,
    access: { level: 'authenticated' },
    rateLimit: 'email_code_request',
    requiresKnownClient: false,
  },
  {
    operationId: 'confirmEmail',
    method: 'POST',
    path: '/api/v1/identity/me/email/verify',
    grpc: `${IDENTITY_ACCOUNT}/ConfirmEmail`,
    access: { level: 'authenticated' },
    rateLimit: 'email_code_verify',
    requiresKnownClient: false,
  },
  {
    // Suppression du compte (UC-ID-11, ADR-036) : contrôle des obligations dans chaque service.
    operationId: 'requestAccountDeletion',
    method: 'POST',
    path: '/api/v1/identity/me/deletion',
    grpc: `${IDENTITY_ACCOUNT}/RequestDeletion`,
    access: { level: 'authenticated' },
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    // Depuis la session restreinte ouverte par une nouvelle connexion pendant le délai.
    operationId: 'cancelAccountDeletion',
    method: 'DELETE',
    path: '/api/v1/identity/me/deletion',
    grpc: `${IDENTITY_ACCOUNT}/CancelDeletion`,
    access: { level: 'authenticated', allowsPendingDeletion: true },
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    // Clés servies depuis le cache de la gateway, alimenté par le JWKS HTTP d'identity (ADR-020) ;
    // l'appel gRPC déclaré par le contrat est la source logique de ce document.
    operationId: 'getJwks',
    method: 'GET',
    path: '/.well-known/jwks.json',
    grpc: `${IDENTITY_AUTH}/GetSigningKeys`,
    access: { level: 'public' },
    rateLimit: 'public',
    requiresKnownClient: false,
  },
  ...ORGANIZATION_ROUTES,
  ...ACCOUNT_ROUTES,
  ...CLEANING_ROUTES,
  ...BILLING_ROUTES,
  ...PAYMENT_ROUTES,
  ...NOTIFICATION_ROUTES,
  ...WALLET_ROUTES,
  ...FILE_ROUTES,
  ...DOCUMENT_ROUTES,
  ...RECOVERY_ROUTES,
  // Fiche client
  ...CUSTOMER_ROUTES,
  // Finance (ADR-065)
  ...FINANCE_ROUTES,
] as const satisfies readonly RouteDefinition[];

export type OperationId = (typeof ROUTE_MANIFEST)[number]['operationId'];

export function findRoute(operationId: string): RouteDefinition | undefined {
  return (ROUTE_MANIFEST as readonly RouteDefinition[]).find((route) => route.operationId === operationId);
}
