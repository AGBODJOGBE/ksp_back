import { AppError, currentDeadline } from '@ksp/platform';
import { type CallerPermissions } from '../../domain/access/access-policy';
import { type CleaningCall } from '../cleaning/cleaning.ports';
import { type Json } from '../common/api.ports';
import { type RecoveryRequest } from '../recovery/recovery.ports';
import { CustomerFileUseCase } from './customer-file.use-case';

const AWA = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0002';
const BENIN_PROPRE = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0a01';
const NOW = new Date('2026-11-27T10:00:00.000Z');
const xof = (amount: number) => ({ amount, currency: 'XOF' });

const READ = 'identity.customer.read';
const ALL: CallerPermissions = {
  global: [
    READ,
    'identity.customer.read_contact',
    'identity.customer.read_wallet',
    'identity.customer.read_cleaning',
    'identity.customer.read_recovery',
    'identity.customer.read_billing',
  ],
  byZone: {},
};
const CLEANING_HEAD: CallerPermissions = { global: [READ, 'identity.customer.read_cleaning'], byZone: {} };

const refused = () => AppError.forbidden('AUTH_FORBIDDEN', "Vous n'avez pas les droits nécessaires.");
const down = (service: string) => AppError.unavailable(`${service}_UNAVAILABLE`, 'Service indisponible.');
const many = (count: number, make: (index: number) => Json): Json[] =>
  Array.from({ length: count }, (_, index) => make(index));

type CleaningHandler = (call: CleaningCall) => Promise<unknown>;

function setup(blockTimeoutMs = 4000) {
  const failures: [string, string][] = [];
  const customers = {
    search: jest.fn(async (): Promise<Json> => ({ data: [], nextCursor: null })),
    getPerson: jest.fn(async (userId: string) => ({
      userId,
      firstName: 'Awa',
      organizations: [{ organizationId: BENIN_PROPRE, role: 'org_admin' }],
    })),
    getOrganization: jest.fn(async (organizationId: string) => ({
      organizationId,
      legalName: 'SARL Bénin Propre',
      members: [{ userId: AWA, role: 'org_admin' }],
    })),
  };
  const wallet = {
    getHolderWallet: jest.fn(async (): Promise<Json> => ({
      balance: xof(8750),
      prepaid: { balance: xof(5000) },
    })),
    listHolderStatement: jest.fn(async (): Promise<Json> => ({
      data: many(10, (index) => ({ transactionId: `t${index}` })),
      nextCursor: 'suite',
    })),
    listWithdrawals: jest.fn(
      async (_page: unknown, filters: { status?: string | undefined }): Promise<Json> => ({
        data:
          filters.status === 'requested'
            ? [{ id: 'w-requested', requestedAt: '2026-11-20T09:00:00.000Z' }]
            : filters.status === 'submitted'
              ? [{ id: 'w-submitted', requestedAt: '2026-11-25T09:00:00.000Z' }]
              : [],
        nextCursor: null,
      }),
    ),
    listWalletPayouts: jest.fn(
      async (_page: unknown, filters: { status?: string | undefined }): Promise<Json> => ({
        data: filters.status === 'submitted' ? [{ id: 'p1', createdAt: '2026-11-26T09:00:00.000Z' }] : [],
        nextCursor: null,
      }),
    ),
  };
  const cleaningHandlers: Record<string, CleaningHandler> = {
    cleaningListRequests: async () => ({
      data: many(5, (index) => ({ id: `r${index}` })),
      nextCursor: 'suite',
      total: 12,
    }),
    cleaningListPrograms: async (call) =>
      call.query['status'] === 'in_progress'
        ? { data: [{ id: 'prog-1' }, { id: 'prog-2' }], nextCursor: null, total: 2 }
        : { data: [{ id: 'prog-3' }], nextCursor: null, total: 1 },
    cleaningListProgramSessions: async (call) =>
      call.params['id'] === 'prog-3'
        ? { data: [{ amountDue: xof(15000) }, { amountDue: xof(15000) }], nextCursor: null, total: 2 }
        : call.params['id'] === 'prog-1'
          ? { data: [{ amountDue: xof(7500) }], nextCursor: null, total: 1 }
          : { data: [], nextCursor: null, total: 0 },
    cleaningListClaims: async (call) =>
      call.query['status'] === 'open'
        ? { data: [{ id: 'c-open', openedAt: '2026-11-20T08:00:00.000Z' }], nextCursor: null, total: 1 }
        : { data: [{ id: 'c-progress', openedAt: '2026-11-22T08:00:00.000Z' }], nextCursor: null, total: 1 },
  };
  const cleaning = {
    call: jest.fn((operationId: string, call: CleaningCall) => cleaningHandlers[operationId]!(call)),
  };
  const recovery = {
    call: jest.fn(async (_operationId: string, _request: RecoveryRequest): Promise<Json> => ({
      cases: many(7, (index) => ({ id: `case-${index}`, due: xof(100_000), paid: xof(10_000 * index) })),
      nextCursor: null,
      total: 7,
    })),
  };
  const billing = {
    listInvoices: jest.fn(async (_page: unknown, filters: { status?: string | undefined }): Promise<Json> =>
      filters.status === 'overdue'
        ? {
            data: [
              { id: 'i-1', balance: xof(15000) },
              { id: 'i-2', balance: xof(5000) },
            ],
            nextCursor: null,
          }
        : { data: many(5, (index) => ({ id: `invoice-${index}` })), nextCursor: 'suite' },
    ),
  };
  const payment = {
    listPayments: jest.fn(async (): Promise<Json> => ({ data: [{ id: 'pay-1' }], nextCursor: null })),
  };
  const useCase = new CustomerFileUseCase(
    customers,
    { wallet, cleaning, recovery, billing, payment },
    { now: () => NOW },
    { blockTimeoutMs, onBlockFailure: (block, code) => failures.push([block, code]) },
  );
  return { useCase, customers, wallet, cleaning, cleaningHandlers, recovery, billing, payment, failures };
}

type Block = { status: string; data: Json | null; links: { name: string }[] };
const block = (file: Json, name: string) => file[name] as Block;

describe('CustomerFileUseCase : fiche d’une personne', () => {
  it('tous les droits : identité, puis un bloc par activité, lus avec les filtres de la personne', async () => {
    const { useCase, wallet, cleaning, recovery, billing, payment } = setup();
    const file = await useCase.person(AWA, ALL);

    expect(Object.keys(file)).toEqual(['kind', 'identity', 'wallet', 'cleaning', 'recovery', 'billing']);
    expect(file['kind']).toBe('person');
    expect(file['identity']).toEqual({
      status: 'ok',
      data: {
        userId: AWA,
        firstName: 'Awa',
        organizations: [{ organizationId: BENIN_PROPRE, role: 'org_admin' }],
      },
      links: [
        {
          name: 'organization',
          path: `/api/v1/admin/customers/organizations/${BENIN_PROPRE}`,
          query: {},
        },
      ],
    });

    // Portefeuille : soldes, 10 derniers mouvements, retraits et reversements en cours par statut.
    expect(block(file, 'wallet')).toMatchObject({
      status: 'ok',
      data: {
        prepaidBalance: xof(5000),
        owedBalance: xof(8750),
        pendingWithdrawals: [{ id: 'w-submitted' }, { id: 'w-requested' }],
        pendingPayouts: [{ id: 'p1' }],
      },
    });
    expect(block(file, 'wallet').data?.['lastEntries']).toHaveLength(10);
    const holder = { type: 'user', id: AWA };
    expect(wallet.getHolderWallet).toHaveBeenCalledWith(holder);
    expect(wallet.listHolderStatement).toHaveBeenCalledWith(holder, { limit: 10 }, undefined);
    expect(wallet.listWithdrawals.mock.calls.map(([page, filters]) => [page, filters])).toEqual(
      ['requested', 'awaiting_approval', 'submitted'].map((status) => [{ limit: 20 }, { status, holder }]),
    );
    expect(wallet.listWalletPayouts.mock.calls.map(([, filters]) => filters)).toEqual(
      ['pending_submission', 'submitted'].map((status) => ({ status, holder })),
    );

    // Nettoyage : séances impayées des programmes en cours et suspendus.
    expect(block(file, 'cleaning')).toMatchObject({
      status: 'ok',
      data: {
        requests: { total: 12 },
        activePrograms: { total: 2, latest: [{ id: 'prog-1' }, { id: 'prog-2' }] },
        unpaidSessions: { count: 3, amountDue: xof(37500), complete: true },
        openClaims: { total: 2, latest: [{ id: 'c-progress' }, { id: 'c-open' }] },
      },
    });
    const cleaningCalls = cleaning.call.mock.calls.map(([operationId, call]) => [
      operationId,
      call.params,
      call.query,
      call.read,
    ]);
    expect(cleaningCalls).toEqual(
      expect.arrayContaining([
        ['cleaningListRequests', {}, { customerId: AWA, limit: 5 }, true],
        ['cleaningListPrograms', {}, { customerId: AWA, status: 'in_progress', limit: 100 }, true],
        ['cleaningListPrograms', {}, { customerId: AWA, status: 'suspended', limit: 100 }, true],
        ['cleaningListClaims', {}, { customerId: AWA, status: 'open', limit: 5 }, true],
        ['cleaningListClaims', {}, { customerId: AWA, status: 'in_progress', limit: 5 }, true],
        ['cleaningListProgramSessions', { id: 'prog-1' }, { paymentStatus: 'overdue', limit: 100 }, true],
        ['cleaningListProgramSessions', { id: 'prog-3' }, { paymentStatus: 'overdue', limit: 100 }, true],
      ]),
    );
    expect(cleaningCalls).toHaveLength(8);

    // Recouvrement : montants confiés et recouvrés, 5 derniers dossiers.
    expect(block(file, 'recovery').data).toEqual({
      cases: {
        total: 7,
        entrustedAmount: xof(700_000),
        recoveredAmount: xof(210_000),
        complete: true,
        latest: [0, 1, 2, 3, 4].map((index) => ({
          id: `case-${index}`,
          due: xof(100_000),
          paid: xof(10_000 * index),
        })),
      },
    });
    expect(recovery.call).toHaveBeenCalledWith('recoveryAdminListCases', {
      query: { creditorId: AWA, limit: 100 },
    });

    // Factures et paiements.
    expect(block(file, 'billing')).toMatchObject({
      status: 'ok',
      data: {
        unpaidInvoices: { count: 2, amountDue: xof(20000), complete: true },
        latestPayments: [{ id: 'pay-1' }],
      },
    });
    expect(block(file, 'billing').data?.['latestInvoices']).toHaveLength(5);
    expect(billing.listInvoices.mock.calls).toEqual(
      expect.arrayContaining([
        [{ limit: 100 }, { customerId: AWA, status: 'overdue' }],
        [{ limit: 5 }, { customerId: AWA }],
      ]),
    );
    expect(payment.listPayments).toHaveBeenCalledWith({ limit: 5 }, { customerId: AWA });

    // Chaque bloc donne ses liens « voir tout ».
    expect(
      ['wallet', 'cleaning', 'recovery', 'billing'].map((name) =>
        block(file, name).links.map((link) => link.name),
      ),
    ).toEqual([
      ['wallet', 'statement', 'withdrawals', 'payouts'],
      ['requests', 'programs', 'claims'],
      ['cases', 'commissionInvoices'],
      ['invoices', 'payments'],
    ]);
  });

  it('sans le droit d’un bloc : « forbidden », vide, sans aucun appel à son service', async () => {
    const { useCase, wallet, cleaning, recovery, billing, payment, failures } = setup();
    const file = await useCase.person(AWA, CLEANING_HEAD);
    for (const name of ['wallet', 'recovery', 'billing']) {
      expect(block(file, name)).toEqual({ status: 'forbidden', data: null, links: [] });
    }
    expect(block(file, 'cleaning').status).toBe('ok');
    expect(block(file, 'identity').status).toBe('ok');
    expect(wallet.getHolderWallet).not.toHaveBeenCalled();
    expect(wallet.listHolderStatement).not.toHaveBeenCalled();
    expect(recovery.call).not.toHaveBeenCalled();
    expect(billing.listInvoices).not.toHaveBeenCalled();
    expect(payment.listPayments).not.toHaveBeenCalled();
    expect(cleaning.call).toHaveBeenCalled();
    expect(failures).toEqual([]);
  });

  it('permission d’un bloc limitée à des communes : bloc lu', async () => {
    const { useCase } = setup();
    const file = await useCase.person(AWA, {
      global: [READ],
      byZone: { cotonou: ['identity.customer.read_recovery'] },
    });
    expect(block(file, 'recovery').status).toBe('ok');
    expect(block(file, 'wallet').status).toBe('forbidden');
  });

  it('jeton sans permissions : identité seule, tous les blocs refusés', async () => {
    const { useCase } = setup();
    const file = await useCase.person(AWA, undefined);
    expect(block(file, 'identity').status).toBe('ok');
    for (const name of ['wallet', 'cleaning', 'recovery', 'billing']) {
      expect(block(file, name).status).toBe('forbidden');
    }
  });

  it('service en panne : son bloc « unavailable » avec ses liens, le reste rendu', async () => {
    const { useCase, recovery, failures } = setup();
    recovery.call.mockRejectedValue(down('RECOVERY'));
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'recovery')).toMatchObject({ status: 'unavailable', data: null });
    expect(block(file, 'recovery').links.map((link) => link.name)).toEqual(['cases', 'commissionInvoices']);
    for (const name of ['identity', 'wallet', 'cleaning', 'billing']) {
      expect(block(file, name).status).toBe('ok');
    }
    expect(failures).toEqual([['recovery', 'RECOVERY_UNAVAILABLE']]);
  });

  it('un seul appel du bloc échoue (payment) : le bloc entier est « unavailable »', async () => {
    const { useCase, payment, failures } = setup();
    payment.listPayments.mockRejectedValue(new Error('réponse illisible'));
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'billing')).toMatchObject({ status: 'unavailable', data: null });
    expect(failures).toEqual([['billing', 'ERROR']]);
  });

  it('refus du service lui-même (il revérifie ses droits) : bloc « forbidden », sans lien', async () => {
    const { useCase, wallet, failures } = setup();
    wallet.getHolderWallet.mockRejectedValue(refused());
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'wallet')).toEqual({ status: 'forbidden', data: null, links: [] });
    expect(failures).toEqual([]);
  });

  it('identity ne connaît pas le client : l’erreur sort telle quelle, aucun bloc n’est lu', async () => {
    const { useCase, customers, wallet, cleaning } = setup();
    customers.getPerson.mockRejectedValue(
      AppError.notFound('IDENTITY_USER_NOT_FOUND', 'Compte introuvable.'),
    );
    await expect(useCase.person(AWA, ALL)).rejects.toMatchObject({ code: 'IDENTITY_USER_NOT_FOUND' });
    expect(wallet.getHolderWallet).not.toHaveBeenCalled();
    expect(cleaning.call).not.toHaveBeenCalled();
  });
});

describe('CustomerFileUseCase : délai par bloc', () => {
  afterEach(() => jest.useRealTimers());

  it('bloc trop lent : « unavailable » au bout du délai, les autres rendus', async () => {
    jest.useFakeTimers();
    const { useCase, wallet, failures } = setup(4000);
    wallet.getHolderWallet.mockReturnValue(new Promise<Json>(() => undefined));
    const pending = useCase.person(AWA, ALL);
    await jest.advanceTimersByTimeAsync(3999);
    let settled = false;
    void pending.then(() => (settled = true));
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const file = await pending;
    expect(block(file, 'wallet')).toMatchObject({ status: 'unavailable', data: null });
    expect(block(file, 'cleaning').status).toBe('ok');
    expect(block(file, 'billing').status).toBe('ok');
    expect(failures).toEqual([['wallet', 'TIMEOUT']]);
  });

  it('l’échéance du bloc accompagne ses appels (reprise par les appels gRPC)', async () => {
    const { useCase, recovery, wallet } = setup(2500);
    const seen: (Date | undefined)[] = [];
    recovery.call.mockImplementation(async () => {
      seen.push(currentDeadline());
      return { cases: [], nextCursor: null, total: 0 };
    });
    wallet.getHolderWallet.mockImplementation(async () => {
      seen.push(currentDeadline());
      return { balance: xof(0), prepaid: { balance: xof(0) } };
    });
    await useCase.person(AWA, ALL);
    expect(seen).toEqual([new Date(NOW.getTime() + 2500), new Date(NOW.getTime() + 2500)]);
    expect(currentDeadline()).toBeUndefined();
  });
});

describe('CustomerFileUseCase : bloc Nettoyage', () => {
  it('cleaning refuse une liste (permission de cleaning manquante) : cette partie seule est null', async () => {
    const { useCase, cleaningHandlers, failures } = setup();
    cleaningHandlers['cleaningListClaims'] = async () => Promise.reject(refused());
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'cleaning')).toMatchObject({
      status: 'ok',
      data: { requests: { total: 12 }, activePrograms: { total: 2 }, openClaims: null },
    });

    cleaningHandlers['cleaningListPrograms'] = async () => Promise.reject(refused());
    const withoutPrograms = await useCase.person(AWA, ALL);
    expect(block(withoutPrograms, 'cleaning').data).toMatchObject({
      requests: { total: 12 },
      activePrograms: null,
      unpaidSessions: null,
      openClaims: null,
    });
    expect(failures).toEqual([]);
  });

  it('cleaning refuse toutes les listes : bloc « forbidden »', async () => {
    const { useCase, cleaningHandlers } = setup();
    for (const operationId of Object.keys(cleaningHandlers)) {
      cleaningHandlers[operationId] = async () => Promise.reject(refused());
    }
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'cleaning')).toEqual({ status: 'forbidden', data: null, links: [] });
  });

  it('une liste en panne : bloc « unavailable », même si une autre est refusée', async () => {
    const { useCase, cleaningHandlers, failures } = setup();
    cleaningHandlers['cleaningListClaims'] = async () => Promise.reject(refused());
    cleaningHandlers['cleaningListRequests'] = async () => Promise.reject(down('CLEANING'));
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'cleaning').status).toBe('unavailable');
    expect(failures).toEqual([['cleaning', 'CLEANING_UNAVAILABLE']]);
  });

  it('montants cachés par cleaning (sans cleaning.amounts.read) : nombre rendu, montant null', async () => {
    const { useCase, cleaningHandlers } = setup();
    cleaningHandlers['cleaningListProgramSessions'] = async () => ({
      data: [{ id: 's1' }],
      nextCursor: null,
      total: 1,
    });
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'cleaning').data?.['unpaidSessions']).toEqual({
      count: 3,
      amountDue: null,
      complete: true,
    });
  });

  it('plus de 10 programmes, ou plus de 100 séances pour un programme : total incomplet', async () => {
    const { useCase, cleaning, cleaningHandlers } = setup();
    cleaningHandlers['cleaningListPrograms'] = async (call) =>
      call.query['status'] === 'in_progress'
        ? { data: many(12, (index) => ({ id: `p${index}` })), nextCursor: null, total: 12 }
        : { data: [], nextCursor: null, total: 0 };
    cleaningHandlers['cleaningListProgramSessions'] = async () => ({
      data: [{ amountDue: xof(1000) }],
      nextCursor: null,
      total: 1,
    });
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'cleaning').data).toMatchObject({
      activePrograms: { total: 12 },
      unpaidSessions: { count: 10, amountDue: xof(10_000), complete: false },
    });
    expect((block(file, 'cleaning').data?.['activePrograms'] as Json)['latest']).toHaveLength(5);
    const sessionCalls = cleaning.call.mock.calls.filter(([id]) => id === 'cleaningListProgramSessions');
    expect(sessionCalls).toHaveLength(10);

    cleaningHandlers['cleaningListPrograms'] = async (call) =>
      call.query['status'] === 'in_progress'
        ? { data: [{ id: 'p1' }], nextCursor: null, total: 1 }
        : { data: [], nextCursor: null, total: 0 };
    cleaningHandlers['cleaningListProgramSessions'] = async () => ({
      data: many(100, () => ({ amountDue: xof(100) })),
      nextCursor: 'suite',
      total: 140,
    });
    const second = await useCase.person(AWA, ALL);
    expect(block(second, 'cleaning').data?.['unpaidSessions']).toEqual({
      count: 140,
      amountDue: xof(10_000),
      complete: false,
    });
  });
});

describe('CustomerFileUseCase : totaux des autres blocs', () => {
  it('plus de 100 dossiers ou de 100 factures impayées : `complete` à false', async () => {
    const { useCase, recovery, billing } = setup();
    recovery.call.mockResolvedValue({
      cases: many(100, () => ({ due: xof(1000), paid: xof(100) })),
      nextCursor: 'suite',
      total: 230,
    });
    billing.listInvoices.mockImplementation(async (_page, filters) =>
      filters.status === 'overdue'
        ? { data: many(100, () => ({ balance: xof(500) })), nextCursor: 'suite' }
        : { data: [], nextCursor: null },
    );
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'recovery').data?.['cases']).toMatchObject({
      total: 230,
      entrustedAmount: xof(100_000),
      recoveredAmount: xof(10_000),
      complete: false,
    });
    expect(block(file, 'billing').data?.['unpaidInvoices']).toEqual({
      count: 100,
      amountDue: xof(50_000),
      complete: false,
    });
  });

  it('client sans activité : blocs « ok » et vides', async () => {
    const { useCase, wallet, recovery, billing, payment, cleaningHandlers } = setup();
    const empty = { data: [], nextCursor: null, total: 0 };
    wallet.getHolderWallet.mockResolvedValue({ balance: xof(0), prepaid: { balance: xof(0) } });
    wallet.listHolderStatement.mockResolvedValue(empty);
    wallet.listWithdrawals.mockResolvedValue(empty);
    wallet.listWalletPayouts.mockResolvedValue(empty);
    for (const operationId of Object.keys(cleaningHandlers))
      cleaningHandlers[operationId] = async () => empty;
    recovery.call.mockResolvedValue({ cases: [], nextCursor: null, total: 0 });
    billing.listInvoices.mockResolvedValue({ data: [], nextCursor: null });
    payment.listPayments.mockResolvedValue({ data: [], nextCursor: null });
    const file = await useCase.person(AWA, ALL);
    expect(block(file, 'wallet').data).toEqual({
      prepaidBalance: xof(0),
      owedBalance: xof(0),
      lastEntries: [],
      pendingWithdrawals: [],
      pendingPayouts: [],
    });
    expect(block(file, 'cleaning').data).toEqual({
      requests: { total: 0, latest: [] },
      activePrograms: { total: 0, latest: [] },
      unpaidSessions: { count: 0, amountDue: xof(0), complete: true },
      openClaims: { total: 0, latest: [] },
    });
    expect(block(file, 'recovery').data).toEqual({
      cases: { total: 0, entrustedAmount: xof(0), recoveredAmount: xof(0), complete: true, latest: [] },
    });
    expect(block(file, 'billing').data).toEqual({
      unpaidInvoices: { count: 0, amountDue: xof(0), complete: true },
      latestInvoices: [],
      latestPayments: [],
    });
  });
});

describe('CustomerFileUseCase : fiche d’une organisation', () => {
  it('mêmes blocs pour le titulaire « organisation » ; pas de séances impayées (facture mensuelle)', async () => {
    const { useCase, wallet, cleaning, recovery, billing, payment } = setup();
    const file = await useCase.organization(BENIN_PROPRE, ALL);

    expect(Object.keys(file)).toEqual(['kind', 'organization', 'wallet', 'cleaning', 'recovery', 'billing']);
    expect(file['kind']).toBe('organization');
    expect(file['organization']).toEqual({
      status: 'ok',
      data: {
        organizationId: BENIN_PROPRE,
        legalName: 'SARL Bénin Propre',
        members: [{ userId: AWA, role: 'org_admin' }],
      },
      links: [{ name: 'member', path: `/api/v1/admin/customers/${AWA}`, query: {} }],
    });
    const holder = { type: 'organization', id: BENIN_PROPRE };
    expect(wallet.getHolderWallet).toHaveBeenCalledWith(holder);
    expect(block(file, 'cleaning').data).toMatchObject({
      activePrograms: { total: 2 },
      unpaidSessions: null,
    });
    const cleaningCalls = cleaning.call.mock.calls.map(([operationId, call]) => [operationId, call.query]);
    expect(cleaningCalls).toEqual(
      expect.arrayContaining([
        ['cleaningListRequests', { organizationId: BENIN_PROPRE, limit: 5 }],
        ['cleaningListPrograms', { organizationId: BENIN_PROPRE, status: 'in_progress', limit: 5 }],
        ['cleaningListClaims', { organizationId: BENIN_PROPRE, status: 'open', limit: 5 }],
      ]),
    );
    expect(cleaningCalls.map(([operationId]) => operationId)).not.toContain('cleaningListProgramSessions');
    expect(cleaningCalls).toHaveLength(4);
    expect(recovery.call).toHaveBeenCalledWith('recoveryAdminListCases', {
      query: { creditorId: BENIN_PROPRE, limit: 100 },
    });
    expect(billing.listInvoices).toHaveBeenCalledWith(
      { limit: 100 },
      { organizationId: BENIN_PROPRE, status: 'overdue' },
    );
    expect(payment.listPayments).toHaveBeenCalledWith({ limit: 5 }, { organizationId: BENIN_PROPRE });
    expect(block(file, 'wallet').links[0]).toMatchObject({
      path: `/api/v1/admin/wallet/holders/organization/${BENIN_PROPRE}`,
    });
  });

  it('organisation inconnue : l’erreur d’identity sort telle quelle', async () => {
    const { useCase, customers, recovery } = setup();
    customers.getOrganization.mockRejectedValue(
      AppError.notFound('IDENTITY_ORGANIZATION_NOT_FOUND', 'Organisation introuvable.'),
    );
    await expect(useCase.organization(BENIN_PROPRE, ALL)).rejects.toMatchObject({
      code: 'IDENTITY_ORGANIZATION_NOT_FOUND',
    });
    expect(recovery.call).not.toHaveBeenCalled();
  });
});

describe('CustomerFileUseCase : recherche', () => {
  it('transmise telle quelle à identity', async () => {
    const { useCase, customers } = setup();
    customers.search.mockResolvedValue({ data: [{ id: AWA }], nextCursor: null });
    const input = { query: 'Dossou', kind: 'person' as const, limit: 10 };
    expect(await useCase.search(input)).toEqual({ data: [{ id: AWA }], nextCursor: null });
    expect(customers.search).toHaveBeenCalledWith(input);
  });
});
