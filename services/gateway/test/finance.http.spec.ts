import { AppError } from '@ksp/platform';
import { type NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { type IdentityServer, ORIGINS, startGateway, startIdentityStub, TestKeys } from './support/harness';
import {
  CSV_HEADER,
  CSV_LINE,
  FINANCE_TRANSACTION_ID,
  HOLDER_ID,
  protoCleaningTransaction,
  startWalletStub,
  type WalletServer,
} from './support/wallet-stub';

/**
 * Lecture de la finance (ADR-065) : routes gardées par permission (jamais par rôle), double
 * authentification du back-office, activité fixée par la route pour les routes d'un métier, export
 * CSV rendu tel quel. wallet revérifie chaque appel avec les permissions transmises.
 */
describe('gateway → lecture de la finance', () => {
  let keys: TestKeys;
  let identity: IdentityServer;
  let wallet: WalletServer;
  let app: NestExpressApplication;
  let ip = 0;

  const PLATFORM = 'wallet.platform_wallet.read';
  const READ = 'wallet.transactions.read';
  const EXPORT = 'wallet.transactions.export';
  const CLEANING = 'wallet.transactions.read_cleaning';
  const RECOVERY = 'wallet.transactions.read_recovery';

  beforeAll(async () => {
    keys = await TestKeys.create();
    identity = await startIdentityStub(keys);
    wallet = await startWalletStub(keys);
    app = await startGateway({ identityUrl: identity.url, walletUrl: wallet.url, keys });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await identity?.close();
    await wallet?.close();
  });

  beforeEach(() => wallet.stub.reset());

  /** Personnel du back-office : permissions du jeton, double authentification faite (ou non). */
  const staff = (perms: string[], options: { mfa?: boolean; role?: string } = {}) =>
    keys.accessToken({
      claims: {
        client_id: 'backoffice',
        roles: [{ role: options.role ?? 'finance_officer', scopeType: 'global' }],
        mfa: options.mfa ?? true,
        perms,
      },
    });
  const get = async (url: string, perms: string[], options: { mfa?: boolean; role?: string } = {}) =>
    request(app.getHttpServer())
      .get(url)
      .set('X-Forwarded-For', `192.0.2.${++ip}`)
      .set('Origin', ORIGINS.backoffice)
      .set('Authorization', `Bearer ${await staff(perms, options)}`);

  describe('portefeuille de la plateforme', () => {
    it('gains par activité et par poste, argent de tiers à part ; période et permissions transmises', async () => {
      const res = await get(
        '/api/v1/admin/finance/platform-wallet?from=2026-11-01T00:00:00%2B01:00&to=2026-12-01T00:00:00%2B01:00',
        [PLATFORM],
      );
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        period: { from: '2026-10-31T23:00:00.000Z', to: '2026-11-27T10:15:00.000Z' },
        revenue: { amount: 18125, currency: 'XOF' },
        totalRevenue: { amount: 18125, currency: 'XOF' },
        activities: [
          {
            activity: 'cleaning',
            revenue: { amount: 15000, currency: 'XOF' },
            categories: [{ category: 'session', linesCount: 1 }],
          },
          { activity: 'recovery', categories: [{ category: 'commission_deducted' }] },
        ],
        thirdPartyFunds: { recoveryProvisions: { amount: 7000, currency: 'XOF' }, customerWalletsCount: 1 },
        fundsHeld: { amount: 52000, currency: 'XOF' },
        balanced: true,
      });
      const call = wallet.stub.last('getPlatformWallet')!;
      expect(call.request).toEqual({ from: '2026-11-01T00:00:00+01:00', to: '2026-12-01T00:00:00+01:00' });
      expect(call.context?.user?.permissions).toEqual([PLATFORM]);
    });

    it('permission absente : 403 sans appel de wallet, quel que soit le rôle', async () => {
      for (const role of ['finance_officer', 'super_admin']) {
        const res = await get('/api/v1/admin/finance/platform-wallet', [READ, EXPORT], { role });
        expect(res.status).toBe(403);
        expect(res.body.error).toMatchObject({
          code: 'GATEWAY_FORBIDDEN',
          details: { permission: PLATFORM },
        });
      }
      const statement = await get('/api/v1/admin/finance/platform-wallet/statement', [CLEANING]);
      expect(statement.status).toBe(403);
      expect(wallet.stub.calls).toHaveLength(0);
    });

    it('sans double authentification : 403 GATEWAY_MFA_REQUIRED', async () => {
      const res = await get('/api/v1/admin/finance/platform-wallet', [PLATFORM], { mfa: false });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('GATEWAY_MFA_REQUIRED');
      expect(wallet.stub.calls).toHaveLength(0);
    });

    it('relevé : lignes de produit, filtres transmis', async () => {
      const res = await get(
        '/api/v1/admin/finance/platform-wallet/statement?activity=recovery&category=commission_deducted&limit=50',
        [PLATFORM],
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[1]).toMatchObject({
        account: 'ksp:commission',
        category: 'commission_deducted',
        amount: { amount: 3125, currency: 'XOF' },
        object: null,
      });
      expect(res.body.nextCursor).toBeNull();
      expect(wallet.stub.last('listPlatformWalletStatement')!.request).toMatchObject({
        page: { limit: 50, cursor: '' },
        activity: 'recovery',
        category: 'commission_deducted',
      });
    });
  });

  describe('historique des transactions', () => {
    it('toutes les activités : filtres transmis, titulaire et objet ensemble', async () => {
      const res = await get(
        `/api/v1/admin/finance/transactions?activity=cleaning&category=session&kind=service_payment&caller=cleaning` +
          `&holderType=user&holderId=${HOLDER_ID}&objectType=cleaning_session&objectId=${HOLDER_ID}` +
          `&from=2026-11-01T00:00:00Z&limit=10`,
        [READ],
      );
      expect(res.status).toBe(200);
      expect(res.body.data[0]).toMatchObject({
        id: protoCleaningTransaction.id,
        activity: 'cleaning',
        category: 'session',
        platformRevenue: { amount: 15000, currency: 'XOF' },
        grossAmount: null,
        commission: null,
        commissionRateBps: null,
        object: { service: 'cleaning', objectType: 'cleaning_session', part: null },
        reversesTransactionId: null,
      });
      expect(res.body.data[0]).not.toHaveProperty('entries');
      expect(res.body.data[1]).toMatchObject({
        category: 'collection',
        grossAmount: { amount: 25000, currency: 'XOF' },
        commission: { amount: 3125, currency: 'XOF' },
        commissionRateBps: 1250,
        actorId: null,
      });
      expect(res.body.nextCursor).toBe(FINANCE_TRANSACTION_ID);
      expect(wallet.stub.last('listTransactions')!.request).toEqual({
        page: { limit: 10, cursor: '' },
        filter: {
          activity: 'cleaning',
          category: 'session',
          kind: 'service_payment',
          from: '2026-11-01T00:00:00Z',
          to: '',
          holder: { type: 'user', id: HOLDER_ID },
          objectType: 'cleaning_session',
          objectId: HOLDER_ID,
          caller: 'cleaning',
        },
      });
    });

    it('paramètre invalide : 400 sans appel de wallet', async () => {
      for (const query of [
        'activity=tourism',
        'category=bonus',
        'kind=gift',
        'caller=identity',
        'from=2026-11-01',
        'holderType=user',
        'objectId=x&objectType=cleaning_session',
        'limit=500',
      ]) {
        const res = await get(`/api/v1/admin/finance/transactions?${query}`, [READ]);
        expect({ query, status: res.status }).toEqual({ query, status: 400 });
        expect(res.body.error.code).toBe('GATEWAY_VALIDATION_FAILED');
      }
      expect(wallet.stub.calls).toHaveLength(0);
    });

    it('un admin du Nettoyage : sa route seulement, activité fixée par la route', async () => {
      const cleaningAdmin = { role: 'cleaning_admin' };
      const own = await get(
        '/api/v1/admin/finance/cleaning/transactions?activity=recovery&category=session',
        [CLEANING],
        cleaningAdmin,
      );
      expect(own.status).toBe(200);
      // L'activité vient de la route, jamais de la requête.
      expect(wallet.stub.last('listTransactions')!.request).toMatchObject({
        filter: { activity: 'cleaning', category: 'session' },
      });
      expect(wallet.stub.last('listTransactions')!.context?.user?.permissions).toEqual([CLEANING]);
      wallet.stub.reset();
      for (const url of [
        '/api/v1/admin/finance/transactions',
        '/api/v1/admin/finance/recovery/transactions',
        `/api/v1/admin/finance/recovery/transactions/${FINANCE_TRANSACTION_ID}`,
        `/api/v1/admin/finance/transactions/${FINANCE_TRANSACTION_ID}`,
        '/api/v1/admin/finance/transactions/export?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z',
        '/api/v1/admin/finance/platform-wallet',
      ]) {
        const res = await get(url, [CLEANING], cleaningAdmin);
        expect({ url, status: res.status }).toEqual({ url, status: 403 });
        expect(res.body.error.code).toBe('GATEWAY_FORBIDDEN');
      }
      expect(wallet.stub.calls).toHaveLength(0);
    });

    it('routes par métier : même appel, activité de la route transmise au détail', async () => {
      const list = await get('/api/v1/admin/finance/recovery/transactions', [RECOVERY], {
        role: 'recovery_admin',
      });
      expect(list.status).toBe(200);
      expect(wallet.stub.last('listTransactions')!.request).toMatchObject({
        filter: { activity: 'recovery' },
      });
      const detail = await get(`/api/v1/admin/finance/recovery/transactions/${FINANCE_TRANSACTION_ID}`, [
        RECOVERY,
      ]);
      expect(detail.status).toBe(200);
      expect(wallet.stub.last('getTransaction')!.request).toEqual({
        transactionId: FINANCE_TRANSACTION_ID,
        activity: 'recovery',
      });
      // Transaction d'une autre activité : wallet la rend introuvable.
      wallet.stub.on('getTransaction', () =>
        Promise.reject(AppError.notFound('WALLET_TRANSACTION_NOT_FOUND', 'Introuvable.')),
      );
      const other = await get(`/api/v1/admin/finance/cleaning/transactions/${FINANCE_TRANSACTION_ID}`, [
        CLEANING,
      ]);
      expect(other.status).toBe(404);
      expect(other.body.error.code).toBe('WALLET_TRANSACTION_NOT_FOUND');
      expect(wallet.stub.last('getTransaction')!.request).toMatchObject({ activity: 'cleaning' });
    });

    it('détail : écritures, auteur, annulation ; refus de wallet transmis', async () => {
      const res = await get(`/api/v1/admin/finance/transactions/${FINANCE_TRANSACTION_ID}`, [READ]);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: FINANCE_TRANSACTION_ID,
        entries: [
          { account: 'ksp:collections', direction: 'debit', amount: { amount: 25000, currency: 'XOF' } },
          { direction: 'credit', amount: { amount: 21875, currency: 'XOF' } },
          { account: 'ksp:commission', direction: 'credit', amount: { amount: 3125, currency: 'XOF' } },
        ],
        reversedByTransactionId: null,
      });
      expect(wallet.stub.last('getTransaction')!.request).toEqual({
        transactionId: FINANCE_TRANSACTION_ID,
        activity: '',
      });
      const bad = await get('/api/v1/admin/finance/transactions/pas-un-uuid', [READ]);
      expect(bad.status).toBe(400);
      // Permission retirée entre-temps, ou accordée dans une commune seulement : wallet refuse.
      wallet.stub.on('getTransaction', () =>
        Promise.reject(AppError.forbidden('AUTH_FORBIDDEN', 'Refusé.', { permission: READ })),
      );
      const denied = await get(`/api/v1/admin/finance/transactions/${FINANCE_TRANSACTION_ID}`, [READ]);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('AUTH_FORBIDDEN');
    });
  });

  describe('export CSV', () => {
    const period = 'from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';

    it('fichier CSV : morceaux de wallet mis bout à bout, en-têtes du téléchargement', async () => {
      const chunks = [
        { content: `\uFEFF${CSV_HEADER}\r\n${CSV_LINE}\r\n`, nextCursor: FINANCE_TRANSACTION_ID, rows: 1 },
        { content: `${CSV_LINE}\r\n`, nextCursor: '', rows: 1 },
      ];
      let call = 0;
      wallet.stub.on('exportTransactions', async () => chunks[call++]);
      const res = await get(`/api/v1/admin/finance/transactions/export?${period}&activity=recovery`, [
        EXPORT,
      ]);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['content-disposition']).toBe(
        'attachment; filename="transactions-2026-11-01-2026-12-01.csv"',
      );
      expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.text).toBe(`\uFEFF${CSV_HEADER}\r\n${CSV_LINE}\r\n${CSV_LINE}\r\n`);
      const calls = wallet.stub.calls.filter((each) => each.method === 'exportTransactions');
      expect(calls.map((each) => each.request['cursor'])).toEqual(['', FINANCE_TRANSACTION_ID]);
      expect(calls[0]!.request['filter']).toMatchObject({
        activity: 'recovery',
        from: '2026-11-01T00:00:00Z',
        to: '2026-12-01T00:00:00Z',
      });
    });

    it('période obligatoire ; permission d’export exigée ; refus de wallet en JSON', async () => {
      for (const query of ['', 'from=2026-11-01T00:00:00Z', 'to=2026-12-01T00:00:00Z']) {
        const res = await get(`/api/v1/admin/finance/transactions/export?${query}`, [EXPORT]);
        expect(res.status).toBe(400);
      }
      const denied = await get(`/api/v1/admin/finance/transactions/export?${period}`, [READ]);
      expect(denied.status).toBe(403);
      expect(denied.body.error).toMatchObject({ code: 'GATEWAY_FORBIDDEN', details: { permission: EXPORT } });
      expect(wallet.stub.calls).toHaveLength(0);
      wallet.stub.on('exportTransactions', () =>
        Promise.reject(
          AppError.invalid('WALLET_VALIDATION_FAILED', 'Un export couvre 93 jours au plus.', { field: 'to' }),
        ),
      );
      const tooLong = await get(
        '/api/v1/admin/finance/transactions/export?from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z',
        [EXPORT],
      );
      expect(tooLong.status).toBe(400);
      expect(tooLong.headers['content-type']).toMatch(/^application\/json/);
      expect(tooLong.body.error).toMatchObject({
        code: 'WALLET_VALIDATION_FAILED',
        details: { field: 'to' },
      });
    });
  });
});
