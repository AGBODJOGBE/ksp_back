import { AppError, type PermissionCatalog } from '@ksp/platform';
import { Logger } from '@nestjs/common';
import { WALLET_PERMISSION_CATALOG } from '../../application/rbac/permission-catalog';
import { PermissionCatalogRegistrationService } from './permission-catalog-registration.service';

/** Déclaration du catalogue de wallet au démarrage : même reprise que cleaning (kit commun). */
describe('déclaration du catalogue de wallet au démarrage (ADR-065)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('déclare le catalogue de wallet, réessaie après une panne d’identity', async () => {
    const received: PermissionCatalog[] = [];
    const service = new PermissionCatalogRegistrationService(
      {
        register: async (catalog) => {
          received.push(catalog);
          if (received.length === 1) throw AppError.unavailable('IDENTITY_UNAVAILABLE', 'panne');
          return { permissionsAdded: 5, permissionsRetired: 0, rolesCreated: 0 };
        },
      },
      1_000,
    );
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(received).toEqual([WALLET_PERMISSION_CATALOG]);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(received).toEqual([WALLET_PERMISSION_CATALOG, WALLET_PERMISSION_CATALOG]);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(received).toHaveLength(2);
    service.beforeApplicationShutdown();
  });

  it('délai 0 : déclaration désactivée', async () => {
    const register = jest.fn();
    new PermissionCatalogRegistrationService({ register }, 0).onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(register).not.toHaveBeenCalled();
  });
});
