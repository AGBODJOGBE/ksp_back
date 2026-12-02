import { AppError } from '@ksp/platform';
import { type NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  type IdentityServer,
  ORIGINS,
  startGateway,
  startIdentityStub,
  TestKeys,
  USER_ID,
} from './support/harness';
import { DEBTOR_TOKEN, RECOVERY_ID, type RecoveryServer, startRecoveryStub } from './support/recovery-stub';

/**
 * Ce que la gateway transmet à recovery (ADR-060, ADR-061) : paramètres du chemin et de la requête
 * rangés dans la demande gRPC, corps validé (étalé ou rangé dans son champ), clé d'idempotence,
 * session du débiteur en métadonnée ; réponses limitées aux champs du contrat.
 */
describe('gateway → recovery', () => {
  let keys: TestKeys;
  let identity: IdentityServer;
  let recovery: RecoveryServer;
  let app: NestExpressApplication;
  let withoutRecovery: NestExpressApplication;
  let customer: string;

  beforeAll(async () => {
    keys = await TestKeys.create();
    identity = await startIdentityStub(keys);
    recovery = await startRecoveryStub(keys);
    app = await startGateway({
      identityUrl: identity.url,
      recoveryUrl: recovery.url,
      keys,
      env: { RATE_LIMIT_RECOVERY_DEBTOR_CODE_REQUEST_PER_MINUTE: '2' },
    });
    withoutRecovery = await startGateway({ identityUrl: identity.url, keys });
    customer = await keys.accessToken();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await withoutRecovery?.close();
    await identity?.close();
    await recovery?.close();
  });

  beforeEach(() => recovery.stub.reset());

  const web = (req: request.Test) => req.set('Origin', ORIGINS.web).set('X-Forwarded-For', '192.0.2.10');
  const authed = (req: request.Test) => web(req).set('Authorization', `Bearer ${customer}`);

  it('liste des dossiers : filtres et page rangés dans la demande, utilisateur transmis', async () => {
    const res = await authed(
      request(app.getHttpServer()).get('/api/v1/recovery/cases?status=active&search=SARL&limit=10'),
    );
    expect(res.status).toBe(200);
    const call = recovery.stub.last('listMyCases');
    expect(call?.request).toMatchObject({
      filter: { statuses: ['active'], search: 'SARL' },
      page: { limit: 10 },
    });
    expect(call?.context?.user?.userId).toBe(USER_ID);
    expect(res.body.cases[0]).toMatchObject({ id: RECOVERY_ID, due: { currency: 'XOF' } });
  });

  it('préférences : le corps est rangé dans son champ ; un champ inconnu est refusé sans appel', async () => {
    const preferences = {
      b2bScale: {
        acceptsPaymentPlan: true,
        maxDurationMonths: 12,
        minFirstPaymentBps: 1000,
        firstPaymentWithinDays: 15,
        minInstallment: { amount: 25000, currency: 'XOF' },
        maxDiscountBps: 0,
      },
      b2cScale: {
        acceptsPaymentPlan: true,
        maxDurationMonths: 6,
        minFirstPaymentBps: 1000,
        firstPaymentWithinDays: 15,
        minInstallment: { amount: 5000, currency: 'XOF' },
        maxDiscountBps: 500,
      },
      notifyUserIds: [],
    };
    const ok = await authed(request(app.getHttpServer()).put('/api/v1/recovery/preferences')).send(
      preferences,
    );
    expect(ok.status).toBe(200);
    expect(recovery.stub.last('updateMyPreferences')?.request['preferences']).toMatchObject({
      b2cScale: { maxDiscountBps: 500 },
    });

    const refused = await authed(request(app.getHttpServer()).put('/api/v1/recovery/preferences')).send({
      ...preferences,
      commissionBps: 0,
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('GATEWAY_VALIDATION_FAILED');
    expect(recovery.stub.calls).toHaveLength(1);
  });

  describe('dépôt groupé (ADR-060, complément du 2026-12-01)', () => {
    const FILE = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7009';
    const caseInput = (reference: string) => ({
      kind: 'b2b',
      nature: 'unpaid_invoice',
      debtors: [
        {
          kind: 'company',
          role: 'main',
          legalName: 'SARL Exemple',
          phones: ['+2290197000045'],
          emails: [],
        },
        {
          kind: 'person',
          role: 'guarantor',
          firstNames: 'Koffi',
          lastName: 'Dossou',
          phones: ['+2290196000301'],
          emails: [],
        },
      ],
      claims: [
        {
          reference,
          amount: { amount: 850000, currency: 'XOF' },
          dueDate: '2026-08-31',
          evidenceFileIds: [FILE],
        },
      ],
      priorEffort: { remindersCount: 0, channels: [], debtAcknowledged: false, preserveRelationship: false },
      evidenceFileIds: [FILE],
    });

    it('création : dossiers et clé transmis, réponse au format du contrat ; clé et limites contrôlées', async () => {
      const res = await authed(request(app.getHttpServer()).post('/api/v1/recovery/filings'))
        .set('Idempotency-Key', 'cle-depot-0001')
        .send({ cases: [caseInput('FA-1'), caseInput('FA-2'), caseInput('FA-3')] });
      expect(res.status).toBe(200);
      const call = recovery.stub.last('createCaseFiling');
      expect(call?.request['idempotencyKey']).toBe('cle-depot-0001');
      expect((call?.request['cases'] as unknown[]).length).toBe(3);
      expect(call?.request['cases']).toMatchObject([
        { claims: [{ reference: 'FA-1', evidenceFileIds: [FILE] }], debtors: [{}, { role: 'guarantor' }] },
        {},
        {},
      ]);
      expect(call?.context?.user?.userId).toBe(USER_ID);
      expect(res.body).toMatchObject({
        created: true,
        filing: { id: RECOVERY_ID, feeTotal: { currency: 'XOF' }, cases: [{ caseFee: { currency: 'XOF' } }] },
      });

      const missingKey = await authed(request(app.getHttpServer()).post('/api/v1/recovery/filings')).send({
        cases: [caseInput('FA-1')],
      });
      expect(missingKey.status).toBe(400);
      const tooMany = await authed(request(app.getHttpServer()).post('/api/v1/recovery/filings'))
        .set('Idempotency-Key', 'cle-depot-0002')
        .send({ cases: Array.from({ length: 51 }, (_, index) => caseInput(`FA-${index}`)) });
      expect(tooMany.status).toBe(400);
      expect(tooMany.body.error.code).toBe('GATEWAY_VALIDATION_FAILED');
      const empty = await authed(request(app.getHttpServer()).post('/api/v1/recovery/filings'))
        .set('Idempotency-Key', 'cle-depot-0003')
        .send({ cases: [] });
      expect(empty.status).toBe(400);
      expect(recovery.stub.calls).toHaveLength(1);
      const anonymous = await web(request(app.getHttpServer()).post('/api/v1/recovery/filings'))
        .set('Idempotency-Key', 'cle-depot-0004')
        .send({ cases: [caseInput('FA-1')] });
      expect(anonymous.status).toBe(401);
    });

    it('lecture, mandat groupé et paiement : identifiant du dépôt et clé rangés dans la demande', async () => {
      const id = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7002';
      const read = await authed(request(app.getHttpServer()).get(`/api/v1/recovery/filings/${id}`));
      expect(read.status).toBe(200);
      expect(recovery.stub.last('getCaseFiling')?.request).toEqual({ filingId: id });
      expect(read.body).toMatchObject({ id: RECOVERY_ID, status: expect.any(String) });

      const mandate = await authed(
        request(app.getHttpServer()).post(`/api/v1/recovery/filings/${id}/mandate`),
      ).send({ duplicatesAcknowledged: true });
      expect(mandate.status).toBe(200);
      expect(recovery.stub.last('prepareFilingMandate')?.request).toEqual({
        filingId: id,
        duplicatesAcknowledged: true,
      });
      expect(mandate.body).toMatchObject({ filing: { id: RECOVERY_ID }, signatureRequestId: RECOVERY_ID });

      const pay = await authed(
        request(app.getHttpServer()).post(`/api/v1/recovery/filings/${id}/fee/pay`),
      ).set('Idempotency-Key', 'cle-paiement-depot-1');
      expect(pay.status).toBe(200);
      expect(recovery.stub.last('payFilingFee')?.request).toEqual({
        filingId: id,
        idempotencyKey: 'cle-paiement-depot-1',
      });
      expect(pay.body.feeTotal).toMatchObject({ currency: 'XOF' });

      const badId = await authed(request(app.getHttpServer()).get('/api/v1/recovery/filings/pas-un-uuid'));
      expect(badId.status).toBe(400);
    });

    it('solde insuffisant : l’erreur de recovery et le montant manquant passent tels quels', async () => {
      recovery.stub.on('payFilingFee', () =>
        Promise.reject(
          AppError.precondition('RECOVERY_INSUFFICIENT_FUNDS', 'Solde insuffisant : il manque 35 000 FCFA.', {
            missing: { amount: 35000, currency: 'XOF' },
          }),
        ),
      );
      const res = await authed(
        request(app.getHttpServer()).post(`/api/v1/recovery/filings/${RECOVERY_ID}/fee/pay`),
      ).set('Idempotency-Key', 'cle-paiement-depot-2');
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({
        code: 'RECOVERY_INSUFFICIENT_FUNDS',
        details: { missing: { amount: 35000 } },
      });
    });

    it('pièce rattachée à des créances : claimIds transmis', async () => {
      const claim = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7003';
      const res = await authed(
        request(app.getHttpServer()).post(`/api/v1/recovery/cases/${RECOVERY_ID}/documents`),
      ).send({ fileId: FILE, label: 'Facture', claimIds: [claim] });
      expect(res.status).toBe(200);
      expect(recovery.stub.last('addCaseDocument')?.request).toEqual({
        caseId: RECOVERY_ID,
        fileId: FILE,
        label: 'Facture',
        claimIds: [claim],
      });
      expect(res.body.claimIds).toEqual([RECOVERY_ID]);
    });
  });

  it('débiteur : session transmise en métadonnée, clé d’idempotence dans la demande', async () => {
    const res = await web(request(app.getHttpServer()).post('/api/v1/recovery/debtor/payments'))
      .set('X-Debtor-Session', DEBTOR_TOKEN)
      .set('Idempotency-Key', 'cle-0192f1c4-0002')
      .send({ amount: { amount: 50000, currency: 'XOF' } });
    expect(res.status).toBe(200);
    const call = recovery.stub.last('createDebtorPayment');
    expect(call?.debtorSession).toBe(DEBTOR_TOKEN);
    expect(call?.request).toMatchObject({ idempotencyKey: 'cle-0192f1c4-0002', amount: { amount: 50000 } });
  });

  it('débiteur : session absente ou mal formée, 401 sans appeler recovery', async () => {
    for (const session of [undefined, 'court']) {
      const req = web(request(app.getHttpServer()).get('/api/v1/recovery/debtor/case'));
      const res = await (session ? req.set('X-Debtor-Session', session) : req);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('RECOVERY_DEBTOR_SESSION_INVALID');
    }
    expect(recovery.stub.calls).toHaveLength(0);
  });

  it('erreur métier de recovery transmise telle quelle', async () => {
    recovery.stub.on('verifyDebtorAccessCode', () =>
      Promise.reject(
        AppError.invalid('RECOVERY_DEBTOR_CODE_INVALID', 'Code incorrect.', { attemptsLeft: 4 }),
      ),
    );
    const res = await web(
      request(app.getHttpServer()).post(`/api/v1/recovery/debtor/access/${DEBTOR_TOKEN}/verify`),
    ).send({ code: '482913' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'RECOVERY_DEBTOR_CODE_INVALID',
      details: { attemptsLeft: 4 },
    });
    expect(recovery.stub.last('verifyDebtorAccessCode')?.request).toEqual({
      token: DEBTOR_TOKEN,
      code: '482913',
    });
  });

  it('lien du débiteur mal formé : 404 uniforme, sans appel à recovery ni reprise du jeton', async () => {
    const bad = ['court', `${DEBTOR_TOKEN}x`, `${DEBTOR_TOKEN.slice(0, 42)}.`];
    for (const token of bad) {
      const responses = await Promise.all([
        web(request(app.getHttpServer()).get(`/api/v1/recovery/debtor/access/${token}`)),
        // Corps invalide aussi : le jeton est contrôlé d'abord, aucun indice sur le reste.
        web(request(app.getHttpServer()).post(`/api/v1/recovery/debtor/access/${token}/verify`)).send({
          code: 'abc',
        }),
      ]);
      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RECOVERY_DEBTOR_LINK_INVALID');
        expect(JSON.stringify(res.body)).not.toContain(token);
      }
    }
    expect(recovery.stub.calls).toHaveLength(0);
  });

  it('limite des codes du débiteur : par adresse IP, 429 au-delà, sans appel à recovery', async () => {
    const send = () =>
      request(app.getHttpServer())
        .post(`/api/v1/recovery/debtor/access/${DEBTOR_TOKEN}/code`)
        .set('Origin', ORIGINS.web)
        .set('X-Forwarded-For', '192.0.2.30');
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const refused = await send();
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('GATEWAY_RATE_LIMITED');
    expect(recovery.stub.calls).toHaveLength(2);
  });

  describe('rôles et double authentification', () => {
    const now = () => Math.floor(Date.now() / 1000);
    /** Jeton du back-office : rôles donnés, double authentification faite il y a `mfaAge` secondes. */
    const staff = (roles: string[], mfaAge = 0) =>
      keys.accessToken({
        claims: {
          client_id: 'backoffice',
          mfa: true,
          auth_time: now() - mfaAge,
          roles: roles.map((role) => ({ role, scopeType: 'global' })),
        },
      });
    const partner = (role: string) =>
      keys.accessToken({ claims: { roles: [{ role, scopeType: 'global' }] } });
    /**
     * Huissier ou avocat tel qu'identity émet son jeton (ADR-057) : rôle client seul, permission de
     * terrain dans perms (ou dans une commune, zone_perms).
     */
    const fieldPartner = (claims: Record<string, unknown> = { perms: ['recovery.assignment.perform'] }) =>
      keys.accessToken({ claims: { roles: [{ role: 'customer', scopeType: 'personal' }], ...claims } });
    const backoffice = (req: request.Test, bearer: string) =>
      req
        .set('Origin', ORIGINS.backoffice)
        .set('X-Forwarded-For', '192.0.2.40')
        .set('Authorization', `Bearer ${bearer}`);
    const CASE = `/api/v1/admin/recovery/cases/${RECOVERY_ID}`;

    it('rôle hors de la liste de la route : 403 sans appel à recovery', async () => {
      const http = () => request(app.getHttpServer());
      const refusals: [() => request.Test, string][] = [
        // La finance lit les dossiers mais ne statue pas sur leur recevabilité.
        [() => http().post(`${CASE}/assessment`), await staff(['finance_officer'])],
        // Un chargé ne touche pas à la tarification.
        [() => http().post('/api/v1/admin/recovery/pricing-rules'), await staff(['recovery_agent'])],
        // Un chargé n'enregistre pas d'espèces : la finance seule.
        [() => http().post(`${CASE}/offline-payments`), await staff(['recovery_agent'])],
        // Un huissier partenaire n'entre pas au back-office.
        [() => http().get('/api/v1/admin/recovery/cases'), await partner('recovery_bailiff')],
        // Un client n'entre pas au back-office.
        [() => http().get('/api/v1/admin/recovery/cases'), customer],
      ];
      for (const [req, bearer] of refusals) {
        const res = await backoffice(req().set('Idempotency-Key', 'cle-0192f1c4-0004'), bearer).send({});
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('GATEWAY_FORBIDDEN');
      }
      // Routes des partenaires : ni client, ni chargé du back-office.
      for (const bearer of [customer, await staff(['recovery_agent', 'super_admin'])]) {
        const res = await authed(
          request(app.getHttpServer()).get('/api/v1/recovery/partner/assignments'),
        ).set('Authorization', `Bearer ${bearer}`);
        expect(res.status).toBe(403);
      }
      expect(recovery.stub.calls).toHaveLength(0);
    });

    it('proposition du débiteur et lien du débiteur : chargé et superviseurs seulement, champs transmis', async () => {
      const PLAN = `/api/v1/admin/recovery/payment-plans/${RECOVERY_ID}/review`;
      const RENEWAL = `${CASE}/debtor-link-renewals`;
      const http = () => request(app.getHttpServer());
      // Ni la finance ni le juriste ; la clé d'idempotence est exigée pour une réponse au débiteur.
      for (const [req, bearer] of [
        [() => http().post(PLAN), await staff(['finance_officer'])],
        [() => http().post(PLAN), await staff(['legal_officer'])],
        [() => http().post(RENEWAL), await staff(['finance_officer'])],
      ] as const) {
        const res = await backoffice(req().set('Idempotency-Key', 'cle-0192f1c4-0005'), bearer).send({});
        expect(res.status).toBe(403);
      }
      const agent = await staff(['recovery_agent']);
      const noKey = await backoffice(http().post(PLAN), agent).send({ decision: 'approve' });
      expect(noKey.status).toBe(400);
      const unknown = await backoffice(
        http().post(PLAN).set('Idempotency-Key', 'cle-0192f1c4-0006'),
        agent,
      ).send({
        decision: 'maybe',
      });
      expect(unknown.status).toBe(400);
      expect(recovery.stub.calls).toHaveLength(0);

      const counter = await backoffice(
        http().post(PLAN).set('Idempotency-Key', 'cle-0192f1c4-0007'),
        agent,
      ).send({
        decision: 'counter_propose',
        terms: {
          firstAmount: { amount: 100000, currency: 'XOF' },
          firstDueDate: '2026-12-15',
          rhythm: 'monthly',
          installmentsCount: 5,
        },
      });
      expect(counter.status).toBe(200);
      expect(recovery.stub.last('reviewDebtorPaymentPlan')?.request).toMatchObject({
        planId: RECOVERY_ID,
        decision: 'counter_propose',
        idempotencyKey: 'cle-0192f1c4-0007',
        terms: { installmentsCount: 5, rhythm: 'monthly' },
      });
      expect(counter.body).toMatchObject({ id: RECOVERY_ID, awaiting: 'agent' });
      expect(counter.body).toHaveProperty('counterProposalOf');

      const renewal = await backoffice(http().post(RENEWAL), await staff(['recovery_supervisor'])).send({
        debtorId: RECOVERY_ID,
        reason: 'Lien transmis par erreur',
      });
      expect(renewal.status).toBe(200);
      expect(recovery.stub.last('renewDebtorLink')?.request).toMatchObject({
        caseId: RECOVERY_ID,
        debtorId: RECOVERY_ID,
        reason: 'Lien transmis par erreur',
      });
      expect(Object.keys(renewal.body).sort()).toEqual(['debtorId', 'previousRevoked', 'renewedAt']);
    });

    it('partenaire : permission recovery.assignment.perform exigée, transmise à recovery', async () => {
      const get = (path: string, bearer: string) =>
        web(request(app.getHttpServer()).get(path)).set('Authorization', `Bearer ${bearer}`);
      const ASSIGNMENT = `/api/v1/recovery/partner/assignments/${RECOVERY_ID}`;
      const DOCUMENT = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7002';
      const lawyer = await fieldPartner();
      const res = await get('/api/v1/recovery/partner/assignments', lawyer);
      expect(res.status).toBe(200);
      expect(res.body.assignments[0]).toMatchObject({
        debtorName: expect.any(String),
        amountDue: { currency: 'XOF' },
      });
      expect(recovery.stub.last('listMyAssignments')?.context?.user?.permissions).toEqual([
        'recovery.assignment.perform',
      ]);
      // Permission donnée dans une commune seulement : la route passe aussi, recovery revérifie.
      const zoned = await fieldPartner({ zone_perms: { cotonou: ['recovery.assignment.perform'] } });
      expect((await get('/api/v1/recovery/partner/assignments', zoned)).status).toBe(200);

      const collections = await get(`${ASSIGNMENT}/collections?limit=5&cursor=${RECOVERY_ID}`, lawyer);
      expect(collections.status).toBe(200);
      expect(recovery.stub.last('listMyAssignmentCollections')?.request).toEqual({
        assignmentId: RECOVERY_ID,
        page: { limit: 5, cursor: RECOVERY_ID },
      });
      expect(collections.body.payments[0]).toMatchObject({ transferBy: expect.any(String) });
      const download = await get(`${ASSIGNMENT}/documents/${DOCUMENT}/download-url`, lawyer);
      expect(download.status).toBe(200);
      expect(download.body).toEqual({ url: expect.any(String), expiresAt: expect.any(String) });
      expect(recovery.stub.last('getAssignmentDocumentUrl')?.request).toEqual({
        assignmentId: RECOVERY_ID,
        caseDocumentId: DOCUMENT,
      });
      expect(recovery.stub.calls).toHaveLength(4);

      // Sans la permission : ni le rôle seul dans le jeton, ni un client, ni une autre permission.
      const refused = [
        await partner('recovery_bailiff'),
        customer,
        await fieldPartner({ perms: ['cleaning.session.perform'] }),
      ];
      for (const bearer of refused) {
        for (const path of [
          '/api/v1/recovery/partner/assignments',
          `${ASSIGNMENT}/collections`,
          `${ASSIGNMENT}/documents/${DOCUMENT}/download-url`,
        ]) {
          const denied = await get(path, bearer);
          expect(denied.status).toBe(403);
          expect(denied.body.error.code).toBe('GATEWAY_FORBIDDEN');
        }
      }
      // Curseur ou pièce mal formés : 400 sans appel.
      for (const path of [
        `${ASSIGNMENT}/collections?cursor=12`,
        `${ASSIGNMENT}/documents/pas-un-uuid/download-url`,
      ]) {
        const invalid = await get(path, lawyer);
        expect(invalid.status).toBe(400);
        expect(invalid.body.error.code).toBe('GATEWAY_VALIDATION_FAILED');
      }
      expect(recovery.stub.calls).toHaveLength(4);
    });

    it('pièces lisibles par le créancier et au back-office : chemin rangé dans la demande', async () => {
      const DOCUMENT = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7002';
      const http = () => request(app.getHttpServer());
      const mine = await authed(
        http().get(`/api/v1/recovery/cases/${RECOVERY_ID}/documents/${DOCUMENT}/download-url`),
      );
      expect(mine.status).toBe(200);
      expect(mine.body).toEqual({ url: expect.any(String), expiresAt: expect.any(String) });
      expect(recovery.stub.last('getMyCaseDocumentUrl')?.request).toEqual({
        caseId: RECOVERY_ID,
        caseDocumentId: DOCUMENT,
      });
      const url = `${CASE}/documents/${DOCUMENT}/download-url`;
      for (const roles of [['recovery_agent'], ['finance_officer'], ['legal_officer']]) {
        const res = await backoffice(http().get(url), await staff(roles));
        expect(res.status).toBe(200);
      }
      expect(recovery.stub.last('getCaseDocumentUrl')?.request).toEqual({
        caseId: RECOVERY_ID,
        caseDocumentId: DOCUMENT,
      });
      // Hors des lecteurs du dossier, ou double authentification trop ancienne : refusé sans appel.
      const forbidden = await backoffice(http().get(url), await staff(['cleaning_admin']));
      expect(forbidden.status).toBe(403);
      const stale = await backoffice(http().get(url), await staff(['recovery_agent'], 13 * 3600));
      expect(stale.status).toBe(403);
      expect(stale.body.error.code).toBe('GATEWAY_MFA_REQUIRED');
      const invalid = await authed(
        http().get(`/api/v1/recovery/cases/${RECOVERY_ID}/documents/12/download-url`),
      );
      expect(invalid.status).toBe(400);
      expect(recovery.stub.calls).toHaveLength(4);
    });

    it('action sensible : double authentification de moins de 10 minutes', async () => {
      const legal = await staff(['legal_officer'], 20 * 60);
      const read = await backoffice(
        request(app.getHttpServer()).get(`${CASE}/partner-suggestions?kind=bailiff`),
        legal,
      );
      expect(read.status).toBe(200);
      const assign = await backoffice(request(app.getHttpServer()).post(`${CASE}/partner`), legal).send({
        partnerId: RECOVERY_ID,
      });
      expect(assign.status).toBe(403);
      expect(assign.body.error.code).toBe('GATEWAY_MFA_REQUIRED');
      expect(recovery.stub.calls.map((call) => call.method)).toEqual(['suggestPartners']);
    });

    it('pièce montrée au partenaire : juriste, double authentification récente, chemin rangé dans la demande', async () => {
      const DOCUMENT = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d7002';
      const url = `${CASE}/documents/${DOCUMENT}/partner-visibility`;
      const http = () => request(app.getHttpServer());
      for (const roles of [['legal_officer'], ['recovery_admin'], ['super_admin']]) {
        const res = await backoffice(http().post(url), await staff(roles)).send({ visible: false });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: RECOVERY_ID, visibleToPartner: true, visibleToDebtor: true });
      }
      expect(recovery.stub.last('setDocumentPartnerVisibility')?.request).toEqual({
        caseId: RECOVERY_ID,
        caseDocumentId: DOCUMENT,
        visible: false,
      });
      const refusals: [string, unknown, string, number, string][] = [
        // La finance et le chargé ne choisissent pas les pièces du partenaire.
        ['finance_officer', { visible: true }, url, 403, 'GATEWAY_FORBIDDEN'],
        ['recovery_agent', { visible: true }, url, 403, 'GATEWAY_FORBIDDEN'],
        ['legal_officer', { visible: 'oui' }, url, 400, 'GATEWAY_VALIDATION_FAILED'],
        ['legal_officer', {}, url, 400, 'GATEWAY_VALIDATION_FAILED'],
        [
          'legal_officer',
          { visible: true },
          `${CASE}/documents/pas-un-uuid/partner-visibility`,
          400,
          'GATEWAY_VALIDATION_FAILED',
        ],
      ];
      for (const [role, body, path, status, code] of refusals) {
        const res = await backoffice(http().post(path), await staff([role])).send(body as object);
        expect(res.status).toBe(status);
        expect(res.body.error.code).toBe(code);
      }
      const stale = await backoffice(http().post(url), await staff(['legal_officer'], 20 * 60)).send({
        visible: true,
      });
      expect(stale.status).toBe(403);
      expect(stale.body.error.code).toBe('GATEWAY_MFA_REQUIRED');
      expect(recovery.stub.calls).toHaveLength(3);
    });

    it('reste des provisions rendu : finance, clé d’idempotence et jour transmis, réponse au contrat', async () => {
      const url = `${CASE}/provision-refunds`;
      const body = {
        amount: { amount: 25000, currency: 'XOF' },
        reference: 'VIR-2026-0311',
        refundedOn: '2026-12-15',
      };
      const http = () => request(app.getHttpServer());
      const res = await backoffice(http().post(url), await staff(['finance_officer']))
        .set('Idempotency-Key', 'cle-0192f1c4-0005')
        .send(body);
      expect(res.status).toBe(200);
      expect(recovery.stub.last('recordProvisionRefund')?.request).toEqual({
        caseId: RECOVERY_ID,
        idempotencyKey: 'cle-0192f1c4-0005',
        ...body,
        note: '',
      });
      expect(res.body).toMatchObject({
        refund: { id: RECOVERY_ID, refundedOn: '2026-12-15', recordedBy: { type: 'staff' } },
        provisions: [{ status: 'paid', refunded: { currency: 'XOF' } }],
        remainder: { currency: 'XOF' },
      });
      const refusals: [string[], number, string, Record<string, unknown>, boolean][] = [
        // Le juriste et l'administrateur du recouvrement ne tracent pas les remboursements.
        [['legal_officer'], 403, 'GATEWAY_FORBIDDEN', body, true],
        [['recovery_admin'], 403, 'GATEWAY_FORBIDDEN', body, true],
        [['finance_officer'], 400, 'GATEWAY_VALIDATION_FAILED', body, false],
        [['finance_officer'], 400, 'GATEWAY_VALIDATION_FAILED', { ...body, refundedOn: '15/12/2026' }, true],
        [['finance_officer'], 400, 'GATEWAY_VALIDATION_FAILED', { ...body, walletEntry: true }, true],
      ];
      for (const [roles, status, code, payload, withKey] of refusals) {
        const req = backoffice(http().post(url), await staff(roles));
        const res = await (withKey ? req.set('Idempotency-Key', 'cle-0192f1c4-0006') : req).send(payload);
        expect(res.status).toBe(status);
        expect(res.body.error.code).toBe(code);
      }
      const stale = await backoffice(http().post(url), await staff(['super_admin'], 20 * 60))
        .set('Idempotency-Key', 'cle-0192f1c4-0007')
        .send(body);
      expect(stale.status).toBe(403);
      expect(stale.body.error.code).toBe('GATEWAY_MFA_REQUIRED');
      expect(recovery.stub.calls).toHaveLength(1);
    });
  });

  it('service recovery absent : 503 comme pour un service indisponible', async () => {
    const res = await authed(
      request(withoutRecovery.getHttpServer()).get(`/api/v1/recovery/cases/${RECOVERY_ID}`),
    );
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RECOVERY_UNAVAILABLE');
  });
});
