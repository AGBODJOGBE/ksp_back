import { manifestProblems } from '../routing/manifest-rules';
import { CUSTOMER_ROUTES } from '../routing/customer-routes';
import { ROUTE_MANIFEST } from '../routing/route-manifest';
import { DEFAULT_RATE_LIMITS } from '../rate-limit/rate-limits';
import {
  amountOf,
  blockLinks,
  canReadBlock,
  CUSTOMER_BLOCK_PERMISSIONS,
  CUSTOMER_BLOCKS,
  CUSTOMER_FILE_PERMISSION,
  customerFilePath,
  customerFilter,
  sumAmounts,
} from './customer-file';

const USER = { type: 'user', id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0002' } as const;
const ORGANIZATION = { type: 'organization', id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0a01' } as const;

describe('fiche client : droits des blocs', () => {
  it('un droit par bloc, distinct de la permission de la route', () => {
    const permissions = Object.values(CUSTOMER_BLOCK_PERMISSIONS);
    expect(Object.keys(CUSTOMER_BLOCK_PERMISSIONS)).toEqual([...CUSTOMER_BLOCKS]);
    expect(new Set(permissions).size).toBe(CUSTOMER_BLOCKS.length);
    expect(permissions).not.toContain(CUSTOMER_FILE_PERMISSION);
    for (const permission of permissions) expect(permission).toMatch(/^identity\.customer\.read_[a-z]+$/);
  });

  it('bloc lisible avec sa permission, partout ou dans au moins une commune', () => {
    const cleaning = CUSTOMER_BLOCK_PERMISSIONS.cleaning;
    expect(canReadBlock({ global: [cleaning], byZone: {} }, 'cleaning')).toBe(true);
    expect(canReadBlock({ global: [], byZone: { cotonou: [cleaning] } }, 'cleaning')).toBe(true);
    expect(canReadBlock({ global: [cleaning], byZone: {} }, 'wallet')).toBe(false);
    // La permission de la route n'ouvre aucun bloc d'activité.
    expect(canReadBlock({ global: [CUSTOMER_FILE_PERMISSION], byZone: {} }, 'billing')).toBe(false);
    expect(canReadBlock(undefined, 'recovery')).toBe(false);
  });
});

describe('fiche client : liens « voir tout »', () => {
  const routes = new Set(
    ROUTE_MANIFEST.filter((route) => route.method === 'GET').map((route) => route.path as string),
  );
  /** Chemin d'un lien ramené à celui du manifeste : les identifiants redeviennent des paramètres. */
  const template = (path: string) =>
    path
      .replace(/\/holders\/(user|organization)\/[0-9a-f-]{36}/, '/holders/{type}/{id}')
      .replace(/\/customers\/organizations\/[0-9a-f-]{36}$/, '/customers/organizations/{organizationId}')
      .replace(/\/customers\/[0-9a-f-]{36}$/, '/customers/{userId}');

  it.each(CUSTOMER_BLOCKS)('bloc %s : chaque lien est une route GET du manifeste', (block) => {
    for (const holder of [USER, ORGANIZATION]) {
      const links = blockLinks(block, holder);
      expect(links.length).toBeGreaterThan(0);
      expect(new Set(links.map((link) => link.name)).size).toBe(links.length);
      for (const link of links) expect(routes).toContain(template(link.path));
    }
  });

  it('personne : filtres customerId, creditorId et portefeuille « user »', () => {
    expect(customerFilter(USER)).toEqual({ customerId: USER.id });
    expect(blockLinks('wallet', USER)).toEqual([
      { name: 'wallet', path: `/api/v1/admin/wallet/holders/user/${USER.id}`, query: {} },
      { name: 'statement', path: `/api/v1/admin/wallet/holders/user/${USER.id}/statement`, query: {} },
      {
        name: 'withdrawals',
        path: '/api/v1/admin/wallet/withdrawals',
        query: { holderType: 'user', holderId: USER.id },
      },
      {
        name: 'payouts',
        path: '/api/v1/admin/wallet/payouts',
        query: { holderType: 'user', holderId: USER.id },
      },
    ]);
    expect(blockLinks('cleaning', USER).map((link) => [link.name, link.query])).toEqual([
      ['requests', { customerId: USER.id }],
      ['programs', { customerId: USER.id }],
      ['claims', { customerId: USER.id }],
    ]);
    expect(blockLinks('recovery', USER).map((link) => [link.name, link.query])).toEqual([
      ['cases', { creditorId: USER.id }],
      ['commissionInvoices', { creditorId: USER.id }],
    ]);
  });

  it('organisation : filtres organizationId et portefeuille « organization »', () => {
    expect(customerFilter(ORGANIZATION)).toEqual({ organizationId: ORGANIZATION.id });
    expect(blockLinks('billing', ORGANIZATION)).toEqual([
      {
        name: 'invoices',
        path: '/api/v1/admin/billing/invoices',
        query: { organizationId: ORGANIZATION.id },
      },
      {
        name: 'payments',
        path: '/api/v1/admin/payment/payments',
        query: { organizationId: ORGANIZATION.id },
      },
    ]);
    expect(blockLinks('wallet', ORGANIZATION)[0]?.path).toBe(
      `/api/v1/admin/wallet/holders/organization/${ORGANIZATION.id}`,
    );
  });

  it('fiche d’une personne ou d’une organisation : routes du manifeste', () => {
    expect(routes).toContain(template(customerFilePath(USER)));
    expect(routes).toContain(template(customerFilePath(ORGANIZATION)));
  });
});

describe('fiche client : montants', () => {
  it('montant entier en FCFA, null s’il est absent ou mal formé', () => {
    expect(amountOf({ amount: 15000, currency: 'XOF' })).toBe(15000);
    expect(amountOf({ amount: 0, currency: 'XOF' })).toBe(0);
    for (const value of [null, undefined, 15000, { amount: '15000' }, { amount: 1.5 }, {}]) {
      expect(amountOf(value)).toBeNull();
    }
  });

  it('somme des montants ; null dès qu’un montant manque (jamais de somme partielle)', () => {
    expect(sumAmounts([])).toEqual({ amount: 0, currency: 'XOF' });
    expect(sumAmounts([{ amount: 15000 }, { amount: 5000 }])).toEqual({ amount: 20000, currency: 'XOF' });
    expect(sumAmounts([{ amount: 15000 }, null])).toBeNull();
  });
});

describe('fiche client : routes', () => {
  it('respectent les règles du manifeste : permission seule, double authentification du back-office', () => {
    expect(manifestProblems(CUSTOMER_ROUTES, DEFAULT_RATE_LIMITS)).toEqual([]);
    for (const route of CUSTOMER_ROUTES) {
      expect(route.access).toEqual({
        level: 'authenticated',
        permission: CUSTOMER_FILE_PERMISSION,
        recentMfaSeconds: 43_200,
      });
    }
    // La recherche (nom, numéro) voyage dans le corps et porte la limite contre l'énumération.
    expect(CUSTOMER_ROUTES[0]).toMatchObject({ method: 'POST', rateLimit: 'account_lookup' });
  });
});
