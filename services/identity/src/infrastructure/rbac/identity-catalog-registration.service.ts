import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { RegisterCatalogUseCase } from '../../application/rbac/catalog.use-cases';
import { IDENTITY_PERMISSION_CATALOG } from '../../application/rbac/identity-permission-catalog';

export const IDENTITY_CATALOG_RETRY_MS = Symbol('IDENTITY_CATALOG_RETRY_MS');

/**
 * Enregistre le catalogue des permissions d'identity à chaque démarrage (R-RB-01), par le même cas
 * d'usage que les autres services (RegisterCatalog), sans passer par le réseau. Hors du chemin
 * critique : le service démarre et répond sans attendre. Un échec (base injoignable) est journalisé
 * avec le seul code de l'erreur, puis réessayé à intervalle fixe jusqu'au succès ou à l'arrêt du
 * service. Délai 0 : enregistrement désactivé.
 */
@Injectable()
export class IdentityCatalogRegistrationService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(IdentityCatalogRegistrationService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly registerCatalog: RegisterCatalogUseCase,
    @Inject(IDENTITY_CATALOG_RETRY_MS) private readonly retryMs: number,
  ) {}

  onApplicationBootstrap(): void {
    if (this.retryMs <= 0) return;
    void this.attempt();
  }

  beforeApplicationShutdown(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  async attempt(): Promise<void> {
    if (this.stopped) return;
    const catalog = IDENTITY_PERMISSION_CATALOG;
    try {
      const result = await this.registerCatalog.execute(catalog.service, catalog);
      this.logger.log(
        `Catalogue des permissions d'identity enregistré (version ${catalog.version}) : ` +
          `${result.permissionsAdded} permission(s) ajoutée(s), ${result.permissionsRetired} retirée(s), ` +
          `${result.rolesCreated} rôle(s) créé(s)`,
      );
    } catch (error) {
      const { code } = (error ?? {}) as { code?: unknown };
      const reason = typeof code === 'string' ? code : 'erreur';
      this.logger.error(
        `Catalogue des permissions d'identity non enregistré (${reason}) : ` +
          `nouvel essai dans ${Math.round(this.retryMs / 1000)} s`,
      );
      if (this.stopped) return;
      this.timer = setTimeout(() => void this.attempt(), this.retryMs);
      this.timer.unref();
    }
  }
}
