import { CUSTOMER_READ, CUSTOMER_READ_CONTACT } from '../../domain/customer/customer';
import { type CatalogInput } from './catalog.use-cases';
import { type DefaultRole } from './rbac.ports';

/**
 * Catalogue des permissions d'identity (R-RB-01 ; ADR-057) : identity déclare ses propres permissions
 * comme tout service, par le même enregistrement (RegisterCatalog), à chaque démarrage. Il n'en
 * avait aucune avant la fiche client. Chaque permission correspond à un contrôle réel : à la gateway
 * (permission de la route, droit d'un bloc de la fiche) ou ici (coordonnées complètes).
 *
 * Mêmes règles que pour tout catalogue : une version déjà enregistrée est sans effet (toute
 * modification augmente `version`) ; un rôle existant n'est jamais écrasé. Les trois rôles ci-dessous
 * existent déjà : s'ils sont livrés par défaut et que personne ne les a modifiés au back-office, ils
 * reçoivent ces permissions à l'enregistrement ; sinon le super administrateur les coche (R-RB-02).
 * `super_admin` n'y figure pas : il reçoit toutes les permissions du catalogue.
 */

/** Blocs d'activité de la fiche client : le droit de chacun, contrôlé par la gateway. */
export const CUSTOMER_READ_WALLET = 'identity.customer.read_wallet';
export const CUSTOMER_READ_CLEANING = 'identity.customer.read_cleaning';
export const CUSTOMER_READ_RECOVERY = 'identity.customer.read_recovery';
export const CUSTOMER_READ_BILLING = 'identity.customer.read_billing';

const PERMISSIONS: CatalogInput['permissions'] = [
  {
    code: CUSTOMER_READ,
    description: 'Rechercher un client et lire sa fiche : identité et organisations, coordonnées masquées',
  },
  { code: CUSTOMER_READ_CONTACT, description: 'Fiche client : téléphone et e-mail complets' },
  { code: CUSTOMER_READ_WALLET, description: 'Fiche client : bloc Portefeuille' },
  { code: CUSTOMER_READ_CLEANING, description: 'Fiche client : bloc Nettoyage' },
  { code: CUSTOMER_READ_RECOVERY, description: 'Fiche client : bloc Recouvrement' },
  { code: CUSTOMER_READ_BILLING, description: 'Fiche client : bloc Factures et paiements' },
];

/** Rôle du back-office d'un métier, tel que la migration 0004 l'a enregistré. */
function staff(code: string, name: string, description: string, permissions: string[]): DefaultRole {
  return {
    code,
    name,
    description,
    scopeType: 'domain',
    requiresMfa: true,
    backofficeAccess: true,
    sensitive: false,
    permissions,
  };
}

/**
 * Décision du 27/11/2026 : la finance voit tout, coordonnées en clair comprises ; un administrateur
 * de métier ne voit que l'identité (masquée) et le bloc de son métier.
 */
const ROLES: DefaultRole[] = [
  {
    ...staff(
      'finance_officer',
      'Finance',
      'Finance : montants, factures, recharges, remboursements',
      PERMISSIONS.map((permission) => permission.code),
    ),
    sensitive: true,
  },
  staff('cleaning_admin', 'Administrateur Nettoyage', 'Responsable du métier Nettoyage', [
    CUSTOMER_READ,
    CUSTOMER_READ_CLEANING,
  ]),
  staff('recovery_admin', 'Administrateur Recouvrement', 'Responsable du métier Recouvrement', [
    CUSTOMER_READ,
    CUSTOMER_READ_RECOVERY,
  ]),
];

export const IDENTITY_PERMISSION_CATALOG: CatalogInput = {
  service: 'identity',
  version: 1,
  permissions: PERMISSIONS,
  roles: ROLES,
};
