import { PermissionCatalogRegistration, type PermissionCatalogRegistry } from '@ksp/platform';
import { Inject, Injectable } from '@nestjs/common';
import { RECOVERY_PERMISSION_CATALOG } from '../../application/rbac/permission-catalog';

export const PERMISSION_CATALOG_REGISTRY = Symbol('PERMISSION_CATALOG_REGISTRY');
export const CATALOG_REGISTRATION_RETRY_MS = Symbol('CATALOG_REGISTRATION_RETRY_MS');

/**
 * Déclare à identity le catalogue des permissions du Recouvrement à chaque démarrage (ADR-057), hors
 * du chemin critique : le service démarre et répond sans attendre identity. La déclaration et sa
 * reprise (attente doublée à chaque échec, 10 minutes au plus) sont celles du kit, communes aux
 * services ; ce fournisseur fixe le catalogue de recovery. Délai initial 0 : déclaration désactivée.
 */
@Injectable()
export class PermissionCatalogRegistrationService extends PermissionCatalogRegistration {
  constructor(
    @Inject(PERMISSION_CATALOG_REGISTRY) registry: PermissionCatalogRegistry,
    @Inject(CATALOG_REGISTRATION_RETRY_MS) retryMs: number,
  ) {
    super(RECOVERY_PERMISSION_CATALOG, registry, retryMs);
  }
}
