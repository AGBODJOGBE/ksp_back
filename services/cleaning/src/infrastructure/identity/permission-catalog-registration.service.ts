import { PermissionCatalogRegistration } from '@ksp/platform';
import { Inject, Injectable } from '@nestjs/common';
import {
  CLEANING_PERMISSION_CATALOG,
  type PermissionCatalog,
} from '../../application/rbac/permission-catalog';
import { type PermissionCatalogRegistry } from '../../application/rbac/rbac.ports';

export { CATALOG_REGISTRATION_MAX_DELAY_MS } from '@ksp/platform';

export const PERMISSION_CATALOG_REGISTRY = Symbol('PERMISSION_CATALOG_REGISTRY');
export const CATALOG_REGISTRATION_RETRY_MS = Symbol('CATALOG_REGISTRATION_RETRY_MS');

/**
 * Déclare à identity le catalogue des permissions du Nettoyage à chaque démarrage (R-RB-01), hors du
 * chemin critique : le service démarre et répond sans attendre identity. Un échec est journalisé
 * (code de l'erreur seulement) puis réessayé avec une attente qui double à chaque essai, plafonnée à
 * 10 minutes, jusqu'au succès ou à l'arrêt du service. Une panne est un avertissement ; un refus
 * d'identity (catalogue invalide, appelant refusé) une erreur à corriger, réessayée quand même : il
 * peut être levé du côté d'identity. Délai initial 0 : déclaration désactivée.
 *
 * La déclaration et sa reprise sont communes aux services (PermissionCatalogRegistration du kit) ;
 * ce fournisseur fixe le catalogue du Nettoyage.
 */
@Injectable()
export class PermissionCatalogRegistrationService extends PermissionCatalogRegistration<PermissionCatalog> {
  constructor(
    @Inject(PERMISSION_CATALOG_REGISTRY) registry: PermissionCatalogRegistry,
    @Inject(CATALOG_REGISTRATION_RETRY_MS) retryMs: number,
  ) {
    super(CLEANING_PERMISSION_CATALOG, registry, retryMs);
  }
}
