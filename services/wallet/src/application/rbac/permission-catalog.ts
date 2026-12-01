import { type CatalogPermission, type CatalogRole, type PermissionCatalog } from '@ksp/platform';

/**
 * Catalogue des permissions de wallet (ADR-057, ADR-065) : lecture de la finance. Déclaré à identity
 * à chaque démarrage (RegisterCatalog). Chaque permission correspond à un contrôle réel : à la
 * gateway (permission de la route) et dans le service, qui revérifie.
 *
 * Règles d'identity à connaître avant de modifier ce fichier : toute modification augmente
 * `version` ; une permission retirée d'ici n'entre plus dans les jetons ; un rôle livré par défaut que
 * personne n'a modifié au back-office reçoit les permissions déclarées ici pour lui, un rôle modifié
 * n'est jamais écrasé. `super_admin` n'y figure pas : identity lui donne toutes les permissions.
 *
 * Ces permissions ne valent que partout : accordées dans une commune seulement (portée zone), le
 * service les refuse. L'argent ne se lit pas par commune.
 */
export const FINANCE_PERMISSIONS = {
  /** Portefeuille de la plateforme et son relevé. */
  platformWallet: 'wallet.platform_wallet.read',
  /** Toutes les transactions, de toutes les activités. */
  transactions: 'wallet.transactions.read',
  /** Export CSV, dans la limite des activités lisibles. */
  export: 'wallet.transactions.export',
  /** Les transactions d'UNE activité (une permission par métier). */
  activity: {
    cleaning: 'wallet.transactions.read_cleaning',
    recovery: 'wallet.transactions.read_recovery',
  },
} as const;

const PERMISSIONS: readonly CatalogPermission[] = [
  {
    code: FINANCE_PERMISSIONS.platformWallet,
    description: 'Lire le portefeuille de la plateforme : ce que chaque activité a rapporté, et son relevé',
  },
  {
    code: FINANCE_PERMISSIONS.transactions,
    description: 'Lire toutes les transactions, de toutes les activités',
  },
  {
    code: FINANCE_PERMISSIONS.export,
    description: 'Exporter les transactions (CSV), dans la limite des activités lisibles',
  },
  {
    code: FINANCE_PERMISSIONS.activity.cleaning,
    description: 'Lire les transactions du Nettoyage seulement',
  },
  {
    code: FINANCE_PERMISSIONS.activity.recovery,
    description: 'Lire les transactions du Recouvrement seulement',
  },
];

/** Rôle du back-office : double authentification exigée. */
function staff(
  code: string,
  name: string,
  description: string,
  permissions: readonly string[],
  sensitive = false,
): CatalogRole {
  return {
    code,
    name,
    description,
    scopeType: 'domain',
    requiresMfa: true,
    backofficeAccess: true,
    sensitive,
    permissions,
  };
}

/**
 * Rôles livrés par défaut : la finance lit tout ; l'administrateur d'un métier ne lit que les
 * transactions de son activité. Ces trois rôles existent déjà dans identity : seules leurs
 * permissions de wallet sont déclarées ici.
 */
const ROLES: readonly CatalogRole[] = [
  staff(
    'finance_officer',
    'Finance',
    'Finance : montants, factures, recharges, remboursements',
    PERMISSIONS.map((permission) => permission.code),
    true,
  ),
  staff(
    'cleaning_admin',
    'Administrateur Nettoyage',
    'Responsable du métier Nettoyage : tout le module, hors actions de terrain',
    [FINANCE_PERMISSIONS.activity.cleaning],
  ),
  staff('recovery_admin', 'Administrateur Recouvrement', 'Responsable du métier Recouvrement', [
    FINANCE_PERMISSIONS.activity.recovery,
  ]),
];

export const WALLET_PERMISSION_CATALOG: PermissionCatalog<'wallet'> = {
  service: 'wallet',
  version: 1,
  permissions: PERMISSIONS,
  roles: ROLES,
};
