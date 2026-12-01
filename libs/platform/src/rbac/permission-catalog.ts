import { identityV1 } from '@ksp/contracts';
import { type BeforeApplicationShutdown, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { type GrpcCaller } from '../grpc/grpc-caller';

/**
 * Catalogue des permissions d'un service (RBAC dynamique, ADR-057) : la seule liste de ses
 * permissions et de ses rôles livrés par défaut, déclarée à identity à chaque démarrage
 * (IdentityService.RegisterCatalog). Règles d'identity :
 * - le catalogue reçu remplace celui du service : une permission retirée est marquée « retirée » et
 *   n'entre plus dans les jetons ;
 * - une version déjà enregistrée est sans effet : toute modification augmente `version` ;
 * - un rôle absent est créé ; un rôle livré par défaut que personne n'a modifié au back-office reçoit
 *   les permissions du service déclarées pour lui ; un rôle modifié n'est jamais écrasé ;
 * - un service ne déclare que ses propres permissions (`<service>.<module>.<action>`).
 */
export interface CatalogPermission {
  /** `<service>.<module>.<action>`. */
  code: string;
  /** Ce qu'elle permet, affiché à côté de la case à cocher du back-office. */
  description: string;
}

export interface CatalogRole {
  code: string;
  /** Nom affiché au back-office. */
  name: string;
  description: string;
  /** Portée d'une attribution : tout l'écosystème, ou le métier. */
  scopeType: 'global' | 'domain';
  requiresMfa: boolean;
  backofficeAccess: boolean;
  /** Son retrait ferme tout de suite les sessions de la personne. */
  sensitive: boolean;
  permissions: readonly string[];
}

export interface PermissionCatalog<Service extends string = string> {
  service: Service;
  version: number;
  permissions: readonly CatalogPermission[];
  roles: readonly CatalogRole[];
}

/** Bilan d'une déclaration ; tout à 0 pour une version déjà enregistrée. */
export interface CatalogRegistrationResult {
  permissionsAdded: number;
  permissionsRetired: number;
  rolesCreated: number;
}

/**
 * Déclaration du catalogue à identity, avec le jeton de service du déclarant : le service déclaré est
 * toujours celui du jeton. Rejouable sans effet.
 */
export interface PermissionCatalogRegistry<Catalog extends PermissionCatalog = PermissionCatalog> {
  register(catalog: Catalog): Promise<CatalogRegistrationResult>;
}

const SCOPE_TYPE: Readonly<Record<CatalogRole['scopeType'], identityV1.ScopeType>> = {
  global: identityV1.ScopeType.SCOPE_TYPE_GLOBAL,
  domain: identityV1.ScopeType.SCOPE_TYPE_DOMAIN,
};

/**
 * Catalogue déclaré à identity (IdentityService.RegisterCatalog). L'appel est rejouable (une version
 * déjà enregistrée est sans effet) : une panne passagère est retentée une fois par le GrpcCaller. Les
 * refus d'identity (IDENTITY_CATALOG_INVALID…) sont rendus tels quels à l'appelant, qui les journalise.
 */
export class IdentityPermissionCatalog implements PermissionCatalogRegistry {
  constructor(
    private readonly client: identityV1.IdentityServiceClient,
    private readonly caller: GrpcCaller,
  ) {}

  async register(catalog: PermissionCatalog): Promise<CatalogRegistrationResult> {
    const response = await this.caller.call(
      'registerCatalog',
      (metadata) =>
        this.client.registerCatalog(
          {
            service: catalog.service,
            catalogVersion: catalog.version,
            // `service`, `module` et `retired` sont renseignés par identity dans ses réponses.
            permissions: catalog.permissions.map((permission) => ({
              code: permission.code,
              description: permission.description,
              service: '',
              module: '',
              retired: false,
            })),
            roles: catalog.roles.map((role) => ({
              code: role.code,
              scopeType: SCOPE_TYPE[role.scopeType],
              requiresMfa: role.requiresMfa,
              description: role.description,
              permissions: [...role.permissions],
              name: role.name,
              sensitive: role.sensitive,
              backofficeAccess: role.backofficeAccess,
            })),
          },
          metadata,
        ),
      { idempotent: true },
    );
    return {
      permissionsAdded: response.permissionsAdded,
      permissionsRetired: response.permissionsRetired,
      rolesCreated: response.rolesCreated,
    };
  }
}

/** Attente la plus longue entre deux essais : 10 minutes. */
export const CATALOG_REGISTRATION_MAX_DELAY_MS = 600_000;

/** Pannes d'identity (injoignable, trop lent) : elles passent d'elles-mêmes. */
const OUTAGE_KINDS = ['UNAVAILABLE', 'DEADLINE_EXCEEDED'];

/**
 * Déclare à identity le catalogue des permissions d'un service à chaque démarrage, hors du chemin
 * critique : le service démarre et répond sans attendre identity. Un échec est journalisé (code de
 * l'erreur seulement) puis réessayé avec une attente qui double à chaque essai, plafonnée à
 * 10 minutes, jusqu'au succès ou à l'arrêt du service. Une panne est un avertissement ; un refus
 * d'identity (catalogue invalide, appelant refusé) une erreur à corriger, réessayée quand même : il
 * peut être levé du côté d'identity. Délai initial 0 : déclaration désactivée.
 *
 * Chaque service en dérive son propre fournisseur Nest, qui fixe son catalogue.
 */
export class PermissionCatalogRegistration<Catalog extends PermissionCatalog = PermissionCatalog>
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger('PermissionCatalogRegistrationService');
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private failures = 0;

  constructor(
    private readonly catalog: Catalog,
    private readonly registry: PermissionCatalogRegistry<Catalog>,
    private readonly retryMs: number,
  ) {}

  onApplicationBootstrap(): void {
    if (this.retryMs <= 0) return;
    void this.attempt();
  }

  beforeApplicationShutdown(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private async attempt(): Promise<void> {
    if (this.stopped) return;
    const catalog = this.catalog;
    try {
      const result = await this.registry.register(catalog);
      this.logger.log(
        `Catalogue des permissions déclaré à identity (version ${catalog.version}) : ` +
          `${result.permissionsAdded} permission(s) ajoutée(s), ${result.permissionsRetired} retirée(s), ` +
          `${result.rolesCreated} rôle(s) créé(s)`,
      );
    } catch (error) {
      const delayMs = Math.min(this.retryMs * 2 ** this.failures, CATALOG_REGISTRATION_MAX_DELAY_MS);
      this.failures += 1;
      const { kind, code } = (error ?? {}) as { kind?: unknown; code?: unknown };
      const reason = typeof code === 'string' ? code : 'erreur';
      const retry = `nouvel essai dans ${Math.round(delayMs / 1000)} s`;
      if (typeof kind === 'string' && OUTAGE_KINDS.includes(kind)) {
        this.logger.warn(`Catalogue des permissions non déclaré à identity (${reason}) : ${retry}`);
      } else {
        this.logger.error(`Catalogue des permissions refusé par identity (${reason}) : ${retry}`);
      }
      if (this.stopped) return;
      this.timer = setTimeout(() => void this.attempt(), delayMs);
      this.timer.unref();
    }
  }
}
