import { BACKOFFICE_MFA_SECONDS } from '../access/mfa-age';
import { CUSTOMER_FILE_PERMISSION } from '../customer/customer-file';
import { type RouteDefinition } from './route-manifest';

const CUSTOMER_ADMIN = 'ksp.identity.v1.CustomerAdminService';

/** Permission seule condition d'accès (R-RB-02), double authentification de la session du back-office. */
const readers = {
  level: 'authenticated',
  permission: CUSTOMER_FILE_PERMISSION,
  recentMfaSeconds: BACKOFFICE_MFA_SECONDS,
} as const;

/**
 * Fiche client du back-office : recherche d'un client, fiche d'une personne, fiche d'une
 * organisation. L'appel gRPC déclaré est la lecture de l'identité chez identity ; les blocs
 * d'activité sont lus par la gateway dans chaque service (portefeuille, Nettoyage, Recouvrement,
 * factures et paiements), chacun avec son droit. Reprises des extensions x-ksp-* du contrat OpenAPI ;
 * le test de conformité vérifie qu'elles restent identiques.
 */
export const CUSTOMER_ROUTES = [
  {
    // Nom ou numéro dans le corps, jamais dans l'adresse (journalisée) ; limite contre l'énumération.
    operationId: 'searchCustomers',
    method: 'POST',
    path: '/api/v1/admin/customers/search',
    grpc: `${CUSTOMER_ADMIN}/SearchCustomers`,
    access: readers,
    rateLimit: 'account_lookup',
    requiresKnownClient: false,
  },
  {
    operationId: 'getCustomerFile',
    method: 'GET',
    path: '/api/v1/admin/customers/{userId}',
    grpc: `${CUSTOMER_ADMIN}/GetCustomer`,
    access: readers,
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
  {
    operationId: 'getCustomerOrganizationFile',
    method: 'GET',
    path: '/api/v1/admin/customers/organizations/{organizationId}',
    grpc: `${CUSTOMER_ADMIN}/GetCustomerOrganization`,
    access: readers,
    rateLimit: 'authenticated',
    requiresKnownClient: false,
  },
] as const satisfies readonly RouteDefinition[];
