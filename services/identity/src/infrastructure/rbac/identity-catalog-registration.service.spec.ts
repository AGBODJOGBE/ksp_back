import { AppError } from '@ksp/platform';
import { Logger } from '@nestjs/common';
import { type RegisterCatalogUseCase } from '../../application/rbac/catalog.use-cases';
import { IDENTITY_PERMISSION_CATALOG } from '../../application/rbac/identity-permission-catalog';
import { IdentityCatalogRegistrationService } from './identity-catalog-registration.service';

const DONE = { permissionsAdded: 6, permissionsRetired: 0, rolesCreated: 0 };

function setup(retryMs: number, execute: jest.Mock) {
  const service = new IdentityCatalogRegistrationService(
    { execute } as unknown as RegisterCatalogUseCase,
    retryMs,
  );
  return service;
}

describe('IdentityCatalogRegistrationService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('enregistre le catalogue d’identity au démarrage, au nom du service', async () => {
    const execute = jest.fn().mockResolvedValue(DONE);
    const service = setup(30_000, execute);
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith('identity', IDENTITY_PERMISSION_CATALOG);
    // Succès : aucun nouvel essai.
    await jest.advanceTimersByTimeAsync(120_000);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('délai 0 : enregistrement désactivé', async () => {
    const execute = jest.fn().mockResolvedValue(DONE);
    setup(0, execute).onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(execute).not.toHaveBeenCalled();
  });

  it('un échec est journalisé sans détail, puis réessayé jusqu’au succès', async () => {
    const execute = jest
      .fn()
      .mockRejectedValueOnce(new AppError('UNAVAILABLE', 'DATABASE_UNAVAILABLE', 'postgres://secret'))
      .mockRejectedValueOnce(new Error('connexion refusée'))
      .mockResolvedValue(DONE);
    const service = setup(30_000, execute);
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(execute).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(execute).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(90_000);
    expect(execute).toHaveBeenCalledTimes(3);
    const messages = (Logger.prototype.error as jest.Mock).mock.calls.map(([message]) => String(message));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('DATABASE_UNAVAILABLE');
    expect(messages[1]).toContain('(erreur)');
    expect(messages.join(' ')).not.toContain('secret');
    expect(messages.join(' ')).not.toContain('connexion refusée');
  });

  it('à l’arrêt du service, plus aucun essai', async () => {
    const execute = jest.fn().mockRejectedValue(new Error('panne'));
    const service = setup(30_000, execute);
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    service.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
