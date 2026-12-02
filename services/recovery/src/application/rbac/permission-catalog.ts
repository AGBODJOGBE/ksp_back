import { type CatalogPermission, type CatalogRole, type PermissionCatalog } from '@ksp/platform';
import { PARTNER_PERMISSION } from '../shared/access';

/**
 * Catalogue des permissions du Recouvrement (ADR-057, ADR-060 décision 13), déclaré à identity à
 * chaque démarrage (RegisterCatalog). Chaque permission correspond à un contrôle réel : à la gateway
 * (permission de la route) et dans le service, qui revérifie.
 *
 * Aujourd'hui, la seule permission de terrain des partenaires : identity n'écrit les rôles de terrain
 * (sans accès au back-office) que dans les permissions du jeton d'une session des sites (`perms`),
 * jamais dans ses rôles ; les routes /api/v1/recovery/partner/* l'exigent donc, au lieu des rôles
 * `recovery_bailiff` et `recovery_lawyer`. Les routes du back-office restent contrôlées par rôles en
 * attendant leur passage aux permissions (`recovery.case.read`, `recovery.case.work`…).
 *
 * Règles d'identity à connaître avant de modifier ce fichier : toute modification augmente `version` ;
 * une permission retirée d'ici n'entre plus dans les jetons ; un rôle livré par défaut que personne
 * n'a modifié au back-office reçoit les permissions déclarées ici pour lui (les deux rôles partenaires,
 * créés par la migration 0011 d'identity sans permission, la reçoivent ainsi), un rôle modifié n'est
 * jamais écrasé : le super administrateur coche alors la permission au back-office.
 */
const PERMISSIONS: readonly CatalogPermission[] = [
  {
    code: PARTNER_PERMISSION,
    description:
      'Partenaire (huissier, avocat) : lire ses dossiers assignés et leurs pièces, enregistrer ses actes et ses encaissements',
  },
];

/** Rôle partenaire : ni back-office ni double authentification (ADR-060, décision du 2026-11-20). */
function partner(code: string, name: string, description: string): CatalogRole {
  return {
    code,
    name,
    description,
    scopeType: 'domain',
    requiresMfa: false,
    backofficeAccess: false,
    sensitive: false,
    permissions: [PARTNER_PERMISSION],
  };
}

const ROLES: readonly CatalogRole[] = [
  partner('recovery_bailiff', 'Huissier partenaire', 'Huissier de justice partenaire du recouvrement'),
  partner('recovery_lawyer', 'Avocat partenaire', 'Avocat partenaire du recouvrement'),
];

export const RECOVERY_PERMISSION_CATALOG: PermissionCatalog<'recovery'> = {
  service: 'recovery',
  version: 1,
  permissions: PERMISSIONS,
  roles: ROLES,
};
