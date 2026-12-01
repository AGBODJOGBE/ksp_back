import { identityV1 } from '@ksp/contracts';
import { AppError } from '@ksp/platform';
import { type NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { type BillingServer, protoInvoice, startBillingStub } from './support/billing-stub';
import { type CleaningServer, startCleaningStub } from './support/cleaning-stub';
import { primeCleaningLists } from './support/customer-file';
import {
  ACCOUNT_ID,
  type IdentityServer,
  ORGANIZATION_ID,
  ORIGINS,
  startGateway,
  startIdentityStub,
  TestKeys,
  USER_ID,
} from './support/harness';
import { type PaymentServer, startPaymentStub } from './support/payment-stub';
import { type RecoveryServer, startRecoveryStub } from './support/recovery-stub';
import { startWalletStub, type WalletServer } from './support/wallet-stub';

/**
 * Fiche client du back-office : la vraie gateway face aux services simulés. Recherche transmise à
 * identity, fiche composée bloc par bloc (identity, wallet, cleaning, recovery, billing et payment),
 * droit de chaque bloc d'après les permissions du jeton, bloc en panne sans perdre la fiche.
 */
const READ = 'identity.customer.read';
const CONTACT = 'identity.customer.read_contact';
const WALLET = 'identity.customer.read_wallet';
const CLEANING = 'identity.customer.read_cleaning';
const RECOVERY = 'identity.customer.read_recovery';
const BILLING = 'identity.customer.read_billing';

type Block = { status: string; data: Record<string, unknown> | null; links: { name: string }[] };

describe('gateway : fiche client', () => {
  let keys: TestKeys;
  let identity: IdentityServer;
  let cleaning: CleaningServer;
  let billing: BillingServer;
  let payment: PaymentServer;
  let wallet: WalletServer;
  let recovery: RecoveryServer;
  let app: NestExpressApplication;
  let finance: string;
  let cleaningHead: string;
  let recoveryHead: string;
  let supervisor: string;
  let financeWithoutMfa: string;

  beforeAll(async () => {
    keys = await TestKeys.create();
    identity = await startIdentityStub(keys);
    cleaning = await startCleaningStub(keys);
    billing = await startBillingStub(keys);
    payment = await startPaymentStub(keys);
    wallet = await startWalletStub(keys);
    recovery = await startRecoveryStub(keys);
    app = await startGateway({
      identityUrl: identity.url,
      cleaningUrl: cleaning.url,
      billingUrl: billing.url,
      paymentUrl: payment.url,
      walletUrl: wallet.url,
      recoveryUrl: recovery.url,
      keys,
    });
    const staff = (role: string, perms: string[], mfa = true) =>
      keys.accessToken({
        claims: { client_id: 'backoffice', mfa, roles: [{ role, scopeType: 'global' }], perms },
      });
    const everything = [READ, CONTACT, WALLET, CLEANING, RECOVERY, BILLING];
    finance = await staff('finance_officer', everything);
    cleaningHead = await staff('cleaning_admin', [READ, CLEANING]);
    recoveryHead = await staff('recovery_admin', [READ, RECOVERY]);
    supervisor = await staff('cleaning_supervisor', ['cleaning.request.read']);
    financeWithoutMfa = await staff('finance_officer', everything, false);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await Promise.all(
      [identity, cleaning, billing, payment, wallet, recovery].map((server) => server?.close()),
    );
  });

  beforeEach(() => {
    for (const server of [identity, cleaning, billing, payment, wallet, recovery]) server.stub.reset();
    // Listes de cleaning : un élément chacune, dernière page.
    primeCleaningLists(cleaning.stub, {
      cleaningListRequests: { total: 3, nextCursor: '' },
      cleaningListPrograms: { total: 1, nextCursor: '' },
      cleaningListProgramSessions: { total: 2, nextCursor: '' },
      cleaningListClaims: { total: 1, nextCursor: '' },
    });
  });

  const http = (target: NestExpressApplication = app) => request(target.getHttpServer());
  const as = (req: request.Test, token: string) =>
    req.set('Origin', ORIGINS.backoffice).set('Authorization', `Bearer ${token}`);
  const base = '/api/v1/admin/customers';
  const blocks = (body: Record<string, Block>) =>
    Object.fromEntries(
      ['wallet', 'cleaning', 'recovery', 'billing'].map((name) => [name, body[name]!.status]),
    );

  describe('recherche', () => {
    it('personne : corps transmis à identity, valeurs par défaut, numéro complet pour la finance', async () => {
      const res = await as(http().post(`${base}/search`), finance).send({ query: 'Dossou' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: [
          {
            kind: 'person',
            id: ACCOUNT_ID,
            name: 'Awa Dossou',
            phone: '+2290197000045',
            phoneMasked: '+229********45',
            ifu: null,
            status: 'active',
            createdAt: '2026-10-19T12:00:00.000Z',
          },
        ],
        nextCursor: ACCOUNT_ID,
      });
      const call = identity.stub.last('searchCustomers')!;
      expect(call.request).toEqual({
        query: 'Dossou',
        kind: identityV1.CustomerKind.CUSTOMER_KIND_UNSPECIFIED,
        limit: 0,
        cursor: '',
      });
      // L'appelant et ses permissions voyagent dans le contexte : identity revérifie et masque.
      expect(call.context?.user).toMatchObject({ userId: USER_ID, mfa: true });
      expect(call.context?.user?.permissions).toEqual(expect.arrayContaining([READ, CONTACT]));
    });

    it('administrateur du Nettoyage : numéro masqué', async () => {
      const res = await as(http().post(`${base}/search`), cleaningHead).send({ query: 'Dossou', limit: 10 });
      expect(res.status).toBe(200);
      expect(res.body.data[0]).toMatchObject({ phone: null, phoneMasked: '+229********45' });
      expect(identity.stub.last('searchCustomers')!.request).toMatchObject({ limit: 10 });
    });

    it('organisation : genre converti, IFU et état de l’organisation rendus', async () => {
      const res = await as(http().post(`${base}/search`), finance).send({
        query: '3201912345678',
        kind: 'organization',
        cursor: ORGANIZATION_ID,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: [
          {
            kind: 'organization',
            id: ORGANIZATION_ID,
            name: 'SARL Bénin Propre',
            phone: null,
            phoneMasked: null,
            ifu: '3201912345678',
            status: 'active',
            createdAt: '2026-10-27T10:00:00.000Z',
          },
        ],
        nextCursor: null,
      });
      expect(identity.stub.last('searchCustomers')!.request).toEqual({
        query: '3201912345678',
        kind: identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION,
        limit: 0,
        cursor: ORGANIZATION_ID,
      });
    });

    it.each([
      ['recherche absente', {}],
      ['recherche trop courte', { query: 'D' }],
      ['genre inconnu', { query: 'Dossou', kind: 'company' }],
      ['champ inconnu', { query: 'Dossou', phone: '+2290197000045' }],
      ['limite hors bornes', { query: 'Dossou', limit: 51 }],
    ])('%s : 400 sans appeler identity', async (_label, body) => {
      const res = await as(http().post(`${base}/search`), finance).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('GATEWAY_VALIDATION_FAILED');
      expect(identity.stub.calls).toHaveLength(0);
    });

    it('refus d’identity transmis tel quel', async () => {
      identity.stub.on('searchCustomers', () =>
        Promise.reject(
          AppError.invalid('IDENTITY_ACCOUNT_ADMIN_INVALID', 'Recherche invalide.', { field: 'query' }),
        ),
      );
      const res = await as(http().post(`${base}/search`), finance).send({ query: '%%' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'IDENTITY_ACCOUNT_ADMIN_INVALID',
        details: { field: 'query' },
      });
    });
  });

  describe('fiche d’une personne', () => {
    it('finance : fiche complète, chaque bloc lu dans son service avec les filtres du client', async () => {
      billing.stub.on('listInvoices', async (req) => ({
        invoices: req['status'] === 'overdue' ? [protoInvoice, protoInvoice] : [protoInvoice],
        nextCursor: '',
      }));
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), finance);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual([
        'kind',
        'identity',
        'wallet',
        'cleaning',
        'recovery',
        'billing',
      ]);
      expect(res.body.kind).toBe('person');
      expect(blocks(res.body)).toEqual({ wallet: 'ok', cleaning: 'ok', recovery: 'ok', billing: 'ok' });

      // Identité : coordonnées en clair pour la finance, organisations et rôle.
      expect(res.body.identity).toEqual({
        status: 'ok',
        data: {
          userId: ACCOUNT_ID,
          firstName: 'Awa',
          lastName: 'Dossou',
          phone: '+2290197000045',
          phoneMasked: '+229********45',
          email: 'awa.dossou@exemple.bj',
          emailMasked: 'a***@exemple.bj',
          emailVerified: true,
          status: 'active',
          createdAt: '2026-10-19T12:00:00.000Z',
          suspendedAt: null,
          suspensionReason: null,
          deletionRequestedAt: null,
          deletionScheduledFor: null,
          organizations: [
            {
              organizationId: ORGANIZATION_ID,
              legalName: 'SARL Bénin Propre',
              status: 'active',
              role: 'org_admin',
              joinedAt: '2026-10-27T10:00:00.000Z',
            },
          ],
        },
        links: [{ name: 'organization', path: `${base}/organizations/${ORGANIZATION_ID}`, query: {} }],
      });
      expect(identity.stub.last('getCustomer')!.request).toEqual({ userId: ACCOUNT_ID });

      // Portefeuille : titulaire « user », 10 derniers mouvements, retraits et reversements par statut.
      const holder = { type: 'user', id: ACCOUNT_ID };
      expect(res.body.wallet.data).toMatchObject({
        prepaidBalance: { amount: 5000, currency: 'XOF' },
        owedBalance: { amount: 8750, currency: 'XOF' },
      });
      expect(res.body.wallet.data.pendingWithdrawals).toHaveLength(3);
      expect(res.body.wallet.data.pendingPayouts).toHaveLength(2);
      expect(wallet.stub.last('getHolderWallet')!.request).toEqual({ holder });
      expect(wallet.stub.last('listHolderStatement')!.request).toMatchObject({
        holder,
        page: { limit: 10 },
        account: '',
      });
      const statuses = (method: 'listWithdrawals' | 'listWalletPayouts') =>
        wallet.stub.calls
          .filter((call) => call.method === method)
          .map((call) => [call.request['status'], call.request['holder']]);
      expect(statuses('listWithdrawals').sort()).toEqual([
        ['awaiting_approval', holder],
        ['requested', holder],
        ['submitted', holder],
      ]);
      expect(statuses('listWalletPayouts').sort()).toEqual([
        ['pending_submission', holder],
        ['submitted', holder],
      ]);

      // Nettoyage : filtres customerId, séances impayées lues programme par programme.
      expect(res.body.cleaning.data).toMatchObject({
        requests: { total: 3 },
        activePrograms: { total: 1 },
        unpaidSessions: { count: 4, complete: true },
        openClaims: { total: 2 },
      });
      expect(res.body.cleaning.data.requests.latest).toHaveLength(1);
      expect(cleaning.stub.last('listRequests')!.request).toMatchObject({ customerId: ACCOUNT_ID, limit: 5 });
      const programStatuses = cleaning.stub.calls
        .filter((call) => call.method === 'listPrograms')
        .map((call) => [call.request['customerId'], call.request['status']]);
      expect(programStatuses.sort()).toEqual([
        [ACCOUNT_ID, 'in_progress'],
        [ACCOUNT_ID, 'suspended'],
      ]);
      expect(cleaning.stub.last('listProgramSessions')!.request).toMatchObject({
        paymentStatus: 'overdue',
        limit: 100,
      });
      expect(cleaning.stub.calls.filter((call) => call.method === 'listClaims')).toHaveLength(2);

      // Recouvrement : dossiers du créancier.
      expect(res.body.recovery.data.cases).toMatchObject({ total: expect.any(Number) });
      expect(res.body.recovery.data.cases.entrustedAmount.currency).toBe('XOF');
      expect(recovery.stub.last('listCases')!.request).toMatchObject({
        filter: { creditorId: ACCOUNT_ID },
        page: { limit: 100 },
      });

      // Factures et paiements : impayées (overdue), dernières factures, derniers paiements.
      expect(res.body.billing.data.unpaidInvoices).toEqual({
        count: 2,
        amountDue: { amount: 2 * Number(protoInvoice.balance?.amount), currency: 'XOF' },
        complete: true,
      });
      expect(res.body.billing.data.latestInvoices).toHaveLength(1);
      expect(res.body.billing.data.latestPayments).toHaveLength(1);
      const invoiceFilters = billing.stub.calls
        .filter((call) => call.method === 'listInvoices')
        .map((call) => [call.request['customerId'], call.request['organizationId'], call.request['status']]);
      expect(invoiceFilters.sort()).toEqual([
        [ACCOUNT_ID, '', ''],
        [ACCOUNT_ID, '', 'overdue'],
      ]);
      expect(payment.stub.last('listPayments')!.request).toMatchObject({
        customerId: ACCOUNT_ID,
        organizationId: '',
        page: { limit: 5 },
      });

      // Liens « voir tout » et utilisateur transmis à chaque service (il revérifie ses droits).
      expect(res.body.cleaning.links.map((link: { name: string }) => link.name)).toEqual([
        'requests',
        'programs',
        'claims',
      ]);
      for (const stub of [wallet.stub, cleaning.stub, recovery.stub, billing.stub, payment.stub]) {
        expect(stub.calls.at(-1)?.context?.user).toMatchObject({ userId: USER_ID, mfa: true });
      }
    });

    it('administrateur du Nettoyage : bloc Nettoyage seul, coordonnées masquées, aucun autre service appelé', async () => {
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), cleaningHead);
      expect(res.status).toBe(200);
      expect(blocks(res.body)).toEqual({
        wallet: 'forbidden',
        cleaning: 'ok',
        recovery: 'forbidden',
        billing: 'forbidden',
      });
      for (const name of ['wallet', 'recovery', 'billing']) {
        expect(res.body[name]).toEqual({ status: 'forbidden', data: null, links: [] });
      }
      expect(res.body.identity.data).toMatchObject({
        firstName: 'Awa',
        phone: null,
        phoneMasked: '+229********45',
        email: null,
        emailMasked: 'a***@exemple.bj',
      });
      expect(res.body.cleaning.data.requests.total).toBe(3);
      for (const stub of [wallet.stub, recovery.stub, billing.stub, payment.stub]) {
        expect(stub.calls).toHaveLength(0);
      }
    });

    it('administrateur du Recouvrement : bloc Recouvrement seul', async () => {
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), recoveryHead);
      expect(res.status).toBe(200);
      expect(blocks(res.body)).toEqual({
        wallet: 'forbidden',
        cleaning: 'forbidden',
        recovery: 'ok',
        billing: 'forbidden',
      });
      expect(res.body.identity.data.phone).toBeNull();
      expect(cleaning.stub.calls).toHaveLength(0);
    });

    it('service en panne : son bloc « unavailable », le reste rendu', async () => {
      recovery.stub.on('listCases', () =>
        Promise.reject(AppError.unavailable('RECOVERY_UNAVAILABLE', 'Indisponible.')),
      );
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), finance);
      expect(res.status).toBe(200);
      expect(blocks(res.body)).toEqual({
        wallet: 'ok',
        cleaning: 'ok',
        recovery: 'unavailable',
        billing: 'ok',
      });
      expect(res.body.recovery.data).toBeNull();
      expect(res.body.recovery.links.map((link: { name: string }) => link.name)).toEqual([
        'cases',
        'commissionInvoices',
      ]);
      expect(res.body.identity.status).toBe('ok');
    });

    it('service injoignable (aucun serveur) : même résultat, sans erreur pour la fiche', async () => {
      const withoutWallet = await startGateway({
        identityUrl: identity.url,
        cleaningUrl: cleaning.url,
        billingUrl: billing.url,
        paymentUrl: payment.url,
        recoveryUrl: recovery.url,
        keys,
      });
      try {
        const res = await as(http(withoutWallet).get(`${base}/${ACCOUNT_ID}`), finance);
        expect(res.status).toBe(200);
        expect(blocks(res.body)).toEqual({
          wallet: 'unavailable',
          cleaning: 'ok',
          recovery: 'ok',
          billing: 'ok',
        });
        expect(res.body.wallet.data).toBeNull();
        expect(res.body.wallet.links).toHaveLength(4);
      } finally {
        await withoutWallet.close();
      }
    });

    it('refus du service du bloc (il revérifie ses droits) : « forbidden »', async () => {
      wallet.stub.on('getHolderWallet', () =>
        Promise.reject(AppError.forbidden('AUTH_FORBIDDEN', 'Droits insuffisants.')),
      );
      cleaning.stub.on('listClaims', () =>
        Promise.reject(
          AppError.forbidden('AUTH_FORBIDDEN', 'Droits insuffisants.', {
            permission: 'cleaning.claim.manage',
          }),
        ),
      );
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), finance);
      expect(res.status).toBe(200);
      expect(res.body.wallet).toEqual({ status: 'forbidden', data: null, links: [] });
      // Nettoyage : seule la partie refusée par cleaning est vide.
      expect(res.body.cleaning.status).toBe('ok');
      expect(res.body.cleaning.data.openClaims).toBeNull();
      expect(res.body.cleaning.data.requests.total).toBe(3);
    });

    it('client inconnu : 404, aucun bloc lu', async () => {
      identity.stub.on('getCustomer', () =>
        Promise.reject(AppError.notFound('IDENTITY_USER_NOT_FOUND', 'Compte introuvable.')),
      );
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), finance);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('IDENTITY_USER_NOT_FOUND');
      for (const stub of [wallet.stub, cleaning.stub, recovery.stub, billing.stub, payment.stub]) {
        expect(stub.calls).toHaveLength(0);
      }
    });

    it('identity en panne : 503, pas de fiche sans identité', async () => {
      identity.stub.on('getCustomer', () =>
        Promise.reject(AppError.unavailable('IDENTITY_UNAVAILABLE', 'Indisponible.')),
      );
      const res = await as(http().get(`${base}/${ACCOUNT_ID}`), finance);
      expect(res.status).toBe(503);
      expect(wallet.stub.calls).toHaveLength(0);
    });

    it('identifiant mal formé : 400 sans appeler identity', async () => {
      const res = await as(http().get(`${base}/pas-un-uuid`), finance);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'GATEWAY_VALIDATION_FAILED',
        details: { fields: [{ field: 'userId' }] },
      });
      expect(identity.stub.calls).toHaveLength(0);
    });
  });

  describe('fiche d’une organisation', () => {
    const url = `${base}/organizations/${ORGANIZATION_ID}`;

    it('finance : informations légales, membres, mêmes blocs pour le titulaire « organisation »', async () => {
      const res = await as(http().get(url), finance);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual([
        'kind',
        'organization',
        'wallet',
        'cleaning',
        'recovery',
        'billing',
      ]);
      expect(res.body.kind).toBe('organization');
      expect(res.body.organization).toEqual({
        status: 'ok',
        data: {
          organizationId: ORGANIZATION_ID,
          legalName: 'SARL Bénin Propre',
          address: 'Lot 1234, Haie Vive, Cotonou',
          ifu: '3201912345678',
          rccm: null,
          billingEmail: 'compta@beninpropre.bj',
          status: 'active',
          createdAt: '2026-10-27T10:00:00.000Z',
          createdBy: USER_ID,
          reviewedAt: '2026-10-27T11:00:00.000Z',
          rejectionReason: null,
          suspendedAt: null,
          suspensionReason: null,
          members: [
            {
              userId: ACCOUNT_ID,
              firstName: 'Awa',
              lastName: 'Dossou',
              phone: '+2290197000045',
              phoneMasked: '+229********45',
              role: 'org_admin',
              joinedAt: '2026-10-27T10:00:00.000Z',
            },
          ],
        },
        links: [{ name: 'member', path: `${base}/${ACCOUNT_ID}`, query: {} }],
      });
      expect(identity.stub.last('getCustomerOrganization')!.request).toEqual({
        organizationId: ORGANIZATION_ID,
      });
      expect(blocks(res.body)).toEqual({ wallet: 'ok', cleaning: 'ok', recovery: 'ok', billing: 'ok' });

      const holder = { type: 'organization', id: ORGANIZATION_ID };
      expect(wallet.stub.last('getHolderWallet')!.request).toEqual({ holder });
      // Une organisation règle par facture mensuelle : aucune séance lue.
      expect(res.body.cleaning.data.unpaidSessions).toBeNull();
      expect(cleaning.stub.calls.map((call) => call.method)).not.toContain('listProgramSessions');
      expect(cleaning.stub.last('listRequests')!.request).toMatchObject({
        organizationId: ORGANIZATION_ID,
        limit: 5,
      });
      expect(cleaning.stub.last('listRequests')!.request['customerId'] ?? '').toBe('');
      expect(recovery.stub.last('listCases')!.request).toMatchObject({
        filter: { creditorId: ORGANIZATION_ID },
      });
      expect(billing.stub.last('listInvoices')!.request).toMatchObject({
        customerId: '',
        organizationId: ORGANIZATION_ID,
      });
      expect(payment.stub.last('listPayments')!.request).toMatchObject({
        customerId: '',
        organizationId: ORGANIZATION_ID,
      });
      expect(res.body.wallet.links[0].path).toBe(
        `/api/v1/admin/wallet/holders/organization/${ORGANIZATION_ID}`,
      );
    });

    it('administrateur du Nettoyage : numéros des membres masqués, bloc Nettoyage seul', async () => {
      const res = await as(http().get(url), cleaningHead);
      expect(res.status).toBe(200);
      expect(res.body.organization.data.members[0]).toMatchObject({
        phone: null,
        phoneMasked: '+229********45',
      });
      expect(blocks(res.body)).toEqual({
        wallet: 'forbidden',
        cleaning: 'ok',
        recovery: 'forbidden',
        billing: 'forbidden',
      });
    });

    it('organisation inconnue : 404', async () => {
      identity.stub.on('getCustomerOrganization', () =>
        Promise.reject(AppError.notFound('IDENTITY_ORGANIZATION_NOT_FOUND', 'Organisation introuvable.')),
      );
      const res = await as(http().get(url), finance);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('IDENTITY_ORGANIZATION_NOT_FOUND');
      expect(wallet.stub.calls).toHaveLength(0);
    });
  });

  describe('accès', () => {
    const routes: [string, () => request.Test][] = [
      ['recherche', () => http().post(`${base}/search`).send({ query: 'Dossou' })],
      ['fiche d’une personne', () => http().get(`${base}/${ACCOUNT_ID}`)],
      ['fiche d’une organisation', () => http().get(`${base}/organizations/${ORGANIZATION_ID}`)],
    ];

    it.each(routes)('%s : refusée sans la permission, qui est nommée', async (_label, call) => {
      const res = await as(call(), supervisor);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'GATEWAY_FORBIDDEN', details: { permission: READ } });
      expect(identity.stub.calls).toHaveLength(0);
    });

    it.each(routes)('%s : double authentification exigée', async (_label, call) => {
      const res = await as(call(), financeWithoutMfa);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('GATEWAY_MFA_REQUIRED');
      expect(identity.stub.calls).toHaveLength(0);
    });

    it.each(routes)('%s : jeton exigé', async (_label, call) => {
      const res = await call().set('Origin', ORIGINS.backoffice);
      expect(res.status).toBe(401);
      expect(identity.stub.calls).toHaveLength(0);
    });
  });
});
