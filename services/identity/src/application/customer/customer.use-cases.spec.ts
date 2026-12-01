import { AppError, type RequestContext, runWithContext } from '@ksp/platform';
import { InMemoryCustomers } from '../testing/customer-fakes';
import {
  GetCustomerOrganizationUseCase,
  GetCustomerUseCase,
  SearchCustomersUseCase,
} from './customer.use-cases';

const FINANCE = '0192f1c4-0000-7000-8000-00000000f001';
const CLEANING_HEAD = '0192f1c4-0000-7000-8000-00000000ad03';
const AWA = '0192f1c4-0000-7000-8000-00000000c001';
const KOFFI = '0192f1c4-0000-7000-8000-00000000c002';
const GONE = '0192f1c4-0000-7000-8000-00000000c003';
const UNKNOWN = '0192f1c4-0000-7000-8000-00000000ffff';
const BENIN_PROPRE = '0192f1c4-0000-7000-8000-0000000000a1';
const HOTEL = '0192f1c4-0000-7000-8000-0000000000a2';

const READ = 'identity.customer.read';
const CONTACT = 'identity.customer.read_contact';

function setup() {
  let seq = 0;
  const now = new Date('2026-11-27T10:00:00Z');
  const ids = { next: () => `0192f1c4-0000-7000-8000-${String(++seq).padStart(12, '0')}` };
  const clock = { now: () => now };
  const customers = new InMemoryCustomers();
  customers.addPerson({
    id: AWA,
    firstName: 'Awa',
    lastName: 'Dossou',
    phoneE164: '+2290197000045',
    email: 'awa.dossou@exemple.bj',
    emailVerifiedAt: new Date('2026-10-20T08:00:00Z'),
  });
  customers.addPerson({
    id: KOFFI,
    firstName: 'Koffi',
    lastName: 'Dossou',
    phoneE164: '+2290197000099',
    status: 'deletion_pending',
    deletionRequestedAt: new Date('2026-11-20T08:00:00Z'),
    deletionScheduledFor: new Date('2026-12-20T08:00:00Z'),
  });
  customers.addPerson({ id: GONE, firstName: 'Ancien', lastName: 'Dossou', status: 'deleted' });
  // Le personnel n'est pas un client : ni la finance, ni l'administrateur du Nettoyage.
  customers.addPerson({ id: FINANCE, firstName: 'Sena', lastName: 'Dossou', phoneE164: '+2290197000002' });
  customers.addPerson({ id: CLEANING_HEAD, firstName: 'Rachid', lastName: 'Bello' });
  customers.staff.add(FINANCE).add(CLEANING_HEAD);
  customers.addOrganization({ id: BENIN_PROPRE, legalName: 'SARL Bénin Propre', ifu: '3201912345678' });
  customers.addOrganization({
    id: HOTEL,
    legalName: 'Hôtel du Lac',
    ifu: '3201800000001',
    status: 'suspended',
  });
  customers.membersOf.set(BENIN_PROPRE, [
    {
      userId: AWA,
      role: 'org_admin',
      firstName: 'Awa',
      lastName: 'Dossou',
      phoneE164: '+2290197000045',
      joinedAt: new Date('2026-10-27T10:00:00Z'),
    },
  ]);
  return {
    customers,
    search: new SearchCustomersUseCase(customers),
    get: new GetCustomerUseCase(customers, ids, clock),
    getOrganization: new GetCustomerOrganizationUseCase(customers, ids, clock),
    now,
  };
}

/** Appel d'un membre du back-office : permissions du jeton, double authentification faite maintenant. */
function as<T>(
  userId: string,
  permissions: { global?: string[]; byZone?: Record<string, string[]> },
  fn: () => Promise<T>,
  options: { mfa: boolean; mfaAgeSeconds?: number } = { mfa: true },
): Promise<T> {
  const context: RequestContext = {
    correlationId: 'c',
    user: {
      userId,
      sessionId: 's',
      activeContext: 'personal',
      roles: [{ role: 'customer', scopeType: 'personal' }],
      mfa: options.mfa,
      authTime: Math.floor(Date.now() / 1000) - (options.mfaAgeSeconds ?? 0),
      ...(permissions.global ? { permissions: permissions.global } : {}),
      ...(permissions.byZone ? { zonePermissions: permissions.byZone } : {}),
    },
  };
  return runWithContext(context, fn);
}
const asFinance = <T>(fn: () => Promise<T>) => as(FINANCE, { global: [READ, CONTACT] }, fn);
const asCleaningHead = <T>(fn: () => Promise<T>) => as(CLEANING_HEAD, { global: [READ] }, fn);

const rejection = async (promise: Promise<unknown>): Promise<AppError> => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
};

describe('droits de la fiche client', () => {
  const person = { query: 'Dossou', kind: 'person' as const, limit: 0, cursor: '' };

  it('sans utilisateur : AUTH_REQUIRED', async () => {
    const { search } = setup();
    expect((await rejection(search.execute(person))).code).toBe('AUTH_REQUIRED');
  });

  it('sans la permission : AUTH_FORBIDDEN, qui la nomme', async () => {
    const { search, get, getOrganization } = setup();
    const calls: (() => Promise<unknown>)[] = [
      () => search.execute(person),
      () => get.execute(AWA),
      () => getOrganization.execute(BENIN_PROPRE),
    ];
    for (const call of calls) {
      const error = await rejection(as(FINANCE, { global: [CONTACT] }, call));
      expect({ code: error.code, details: error.details }).toEqual({
        code: 'AUTH_FORBIDDEN',
        details: { permission: READ },
      });
    }
  });

  it('sans double authentification, ou trop ancienne : AUTH_MFA_REQUIRED', async () => {
    const { get } = setup();
    const withoutMfa = as(FINANCE, { global: [READ] }, () => get.execute(AWA), { mfa: false });
    expect((await rejection(withoutMfa)).code).toBe('AUTH_MFA_REQUIRED');
    const stale = as(FINANCE, { global: [READ] }, () => get.execute(AWA), {
      mfa: true,
      mfaAgeSeconds: 12 * 3600 + 60,
    });
    expect((await rejection(stale)).code).toBe('AUTH_MFA_REQUIRED');
  });

  it('permission limitée à des communes : acceptée (un client n’a pas de zone)', async () => {
    const { get } = setup();
    const customer = await as(CLEANING_HEAD, { byZone: { cotonou: [READ] } }, () => get.execute(AWA));
    expect(customer.phoneE164).toBeNull();
  });
});

describe('SearchCustomersUseCase', () => {
  it('personnes par nom : clients seulement, les plus récents d’abord, numéro complet pour la finance', async () => {
    const { search } = setup();
    const page = await asFinance(() =>
      search.execute({ query: 'dossou', kind: 'person', limit: 0, cursor: '' }),
    );
    // Ni le compte supprimé, ni la finance (personnel), qui porte pourtant ce nom.
    expect(page.items.map((item) => item.id)).toEqual([KOFFI, AWA]);
    expect(page.items[1]).toEqual({
      kind: 'person',
      id: AWA,
      name: 'Awa Dossou',
      phoneE164: '+2290197000045',
      phoneMasked: '+229********45',
      status: 'active',
      createdAt: new Date('2026-10-01T08:00:00Z'),
      ifu: null,
    });
    expect(page.nextCursor).toBeNull();
  });

  it('numéro masqué sans la permission des coordonnées', async () => {
    const { search } = setup();
    const page = await asCleaningHead(() =>
      search.execute({ query: 'Awa', kind: 'person', limit: 0, cursor: '' }),
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ phoneE164: null, phoneMasked: '+229********45' });
  });

  it('personne par numéro complet, ancienne forme béninoise comprise', async () => {
    const { search } = setup();
    const page = await asFinance(() =>
      search.execute({ query: '+229 97 00 00 45', kind: 'person', limit: 0, cursor: '' }),
    );
    expect(page.items.map((item) => item.id)).toEqual([AWA]);
  });

  it('page par curseur, 50 au plus', async () => {
    const { search } = setup();
    const first = await asFinance(() =>
      search.execute({ query: 'Dossou', kind: 'person', limit: 1, cursor: '' }),
    );
    expect(first.items.map((item) => item.id)).toEqual([KOFFI]);
    expect(first.nextCursor).toBe(KOFFI);
    const next = await asFinance(() =>
      search.execute({ query: 'Dossou', kind: 'person', limit: 1, cursor: first.nextCursor ?? '' }),
    );
    expect(next.items.map((item) => item.id)).toEqual([AWA]);
    expect(next.nextCursor).toBeNull();
    // Un curseur illisible repart du début.
    const restart = await asFinance(() =>
      search.execute({ query: 'Dossou', kind: 'person', limit: 500, cursor: 'x' }),
    );
    expect(restart.items).toHaveLength(2);
  });

  it('organisations par IFU ou raison sociale, tous états confondus', async () => {
    const { search } = setup();
    const byIfu = await asFinance(() =>
      search.execute({ query: '3201 9123 45678', kind: 'organization', limit: 0, cursor: '' }),
    );
    expect(byIfu.items).toEqual([
      {
        kind: 'organization',
        id: BENIN_PROPRE,
        name: 'SARL Bénin Propre',
        phoneE164: null,
        phoneMasked: null,
        status: 'active',
        createdAt: new Date('2026-10-27T10:00:00Z'),
        ifu: '3201912345678',
      },
    ]);
    const byPrefix = await asFinance(() =>
      search.execute({ query: '3201', kind: 'organization', limit: 0, cursor: '' }),
    );
    expect(byPrefix.items.map((item) => item.id)).toEqual([HOTEL, BENIN_PROPRE]);
    const byName = await asCleaningHead(() =>
      search.execute({ query: 'hôtel', kind: 'organization', limit: 0, cursor: '' }),
    );
    expect(byName.items.map((item) => [item.id, item.status])).toEqual([[HOTEL, 'suspended']]);
  });

  it.each([
    ['person', ''],
    ['person', 'a'],
    ['organization', 'B'],
    ['organization', '32019123456789'],
  ] as const)('recherche %s « %s » refusée : IDENTITY_ACCOUNT_ADMIN_INVALID', async (kind, query) => {
    const { search } = setup();
    const error = await rejection(asFinance(() => search.execute({ query, kind, limit: 0, cursor: '' })));
    expect({ code: error.code, details: error.details }).toEqual({
      code: 'IDENTITY_ACCOUNT_ADMIN_INVALID',
      details: { field: 'query' },
    });
  });
});

describe('GetCustomerUseCase', () => {
  it('finance : identité complète, organisations, lecture tracée sans donnée personnelle', async () => {
    const { get, customers, now } = setup();
    const customer = await asFinance(() => get.execute(AWA));
    expect(customer).toEqual({
      id: AWA,
      status: 'active',
      firstName: 'Awa',
      lastName: 'Dossou',
      phoneE164: '+2290197000045',
      phoneMasked: '+229********45',
      email: 'awa.dossou@exemple.bj',
      emailMasked: 'a***@exemple.bj',
      emailVerified: true,
      createdAt: new Date('2026-10-01T08:00:00Z'),
      suspendedAt: null,
      suspensionReason: null,
      deletionRequestedAt: null,
      deletionScheduledFor: null,
      organizations: [
        {
          organizationId: BENIN_PROPRE,
          legalName: 'SARL Bénin Propre',
          status: 'active',
          role: 'org_admin',
          joinedAt: new Date('2026-10-27T10:00:00Z'),
        },
      ],
    });
    expect(customers.reads).toEqual([
      {
        id: '0192f1c4-0000-7000-8000-000000000001',
        actorId: FINANCE,
        kind: 'person',
        subjectId: AWA,
        at: now,
      },
    ]);
  });

  it('sans la permission des coordonnées : téléphone et e-mail masqués, aucune trace', async () => {
    const { get, customers } = setup();
    const customer = await asCleaningHead(() => get.execute(AWA));
    expect(customer).toMatchObject({
      phoneE164: null,
      phoneMasked: '+229********45',
      email: null,
      emailMasked: 'a***@exemple.bj',
      emailVerified: true,
    });
    expect(customers.reads).toEqual([]);
  });

  it('suppression demandée : dates rendues ; compte sans e-mail ni numéro : champs vides', async () => {
    const { get, customers } = setup();
    const pending = await asFinance(() => get.execute(KOFFI));
    expect(pending).toMatchObject({
      status: 'deletion_pending',
      deletionRequestedAt: new Date('2026-11-20T08:00:00Z'),
      deletionScheduledFor: new Date('2026-12-20T08:00:00Z'),
      email: null,
      emailMasked: null,
      emailVerified: false,
      organizations: [],
    });
    customers.addPerson({ id: UNKNOWN });
    expect(await asFinance(() => get.execute(UNKNOWN))).toMatchObject({ phoneE164: null, phoneMasked: null });
  });

  it.each([
    ['inconnu', UNKNOWN],
    ['supprimé', GONE],
    ['du personnel', CLEANING_HEAD],
    ['mal formé', 'pas-un-uuid'],
  ])('compte %s : IDENTITY_USER_NOT_FOUND, sans trace', async (_label, userId) => {
    const { get, customers } = setup();
    expect((await rejection(asFinance(() => get.execute(userId)))).code).toBe('IDENTITY_USER_NOT_FOUND');
    expect(customers.reads).toEqual([]);
  });
});

describe('GetCustomerOrganizationUseCase', () => {
  it('finance : informations légales, membres avec leur numéro, lecture tracée', async () => {
    const { getOrganization, customers, now } = setup();
    const file = await asFinance(() => getOrganization.execute(BENIN_PROPRE));
    expect(file.organization).toMatchObject({
      id: BENIN_PROPRE,
      legalName: 'SARL Bénin Propre',
      ifu: '3201912345678',
      status: 'active',
    });
    expect(file.members).toEqual([
      {
        userId: AWA,
        role: 'org_admin',
        firstName: 'Awa',
        lastName: 'Dossou',
        phoneE164: '+2290197000045',
        phoneMasked: '+229********45',
        joinedAt: new Date('2026-10-27T10:00:00Z'),
      },
    ]);
    expect(customers.reads).toEqual([
      {
        id: '0192f1c4-0000-7000-8000-000000000001',
        actorId: FINANCE,
        kind: 'organization',
        subjectId: BENIN_PROPRE,
        at: now,
      },
    ]);
  });

  it('sans la permission des coordonnées : numéros des membres masqués, aucune trace', async () => {
    const { getOrganization, customers } = setup();
    const file = await asCleaningHead(() => getOrganization.execute(BENIN_PROPRE));
    expect(file.members[0]).toMatchObject({ phoneE164: null, phoneMasked: '+229********45' });
    expect(customers.reads).toEqual([]);
  });

  it('organisation inconnue ou identifiant mal formé : IDENTITY_ORGANIZATION_NOT_FOUND', async () => {
    const { getOrganization } = setup();
    for (const id of [UNKNOWN, 'x']) {
      const error = await rejection(asFinance(() => getOrganization.execute(id)));
      expect(error.code).toBe('IDENTITY_ORGANIZATION_NOT_FOUND');
    }
  });
});
