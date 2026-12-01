import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FINANCE_PERMISSIONS, WALLET_PERMISSION_CATALOG as CATALOG } from './permission-catalog';

/**
 * Catalogue des permissions de wallet (ADR-057, ADR-065) : liste fermée, comparée aux routes de la
 * gateway et au contrat OpenAPI, qui font foi. Les deux fichiers sont lus comme du texte : wallet ne
 * dépend pas du code de la gateway.
 */
const REPOSITORY = join(__dirname, '..', '..', '..', '..', '..');
const GATEWAY_ROUTES = join(REPOSITORY, 'services/gateway/src/domain/routing/finance-routes.ts');
const OPENAPI = join(REPOSITORY, 'contracts/openapi/ksp-api.v1.yaml');

const codes = CATALOG.permissions.map((permission) => permission.code);

/** Permissions exigées par les routes de la finance à la gateway. */
function routePermissions(): string[] {
  const source = readFileSync(GATEWAY_ROUTES, 'utf8');
  return [...new Set([...source.matchAll(/read\('([a-z0-9_.]+)'\)/g)].map(([, code]) => code!))].sort();
}

/** Rôles par défaut de chaque permission de wallet dans le contrat (x-ksp-default-roles), sans super_admin. */
function contractDefaultRoles(): Map<string, string[]> {
  const source = readFileSync(OPENAPI, 'utf8');
  const blocks = source.matchAll(/x-ksp-permission: (\S+)\r?\n\s+x-ksp-default-roles:((?:\r?\n\s+- \S+)+)/g);
  const result = new Map<string, string[]>();
  for (const [, permission, list] of blocks) {
    if (!permission!.startsWith('wallet.')) continue;
    const roles = [...list!.matchAll(/- (\S+)/g)]
      .map(([, code]) => code!)
      .filter((code) => code !== 'super_admin')
      .sort();
    const known = result.get(permission!);
    if (known && known.join() !== roles.join()) {
      throw new Error(`Rôles par défaut différents d'une route à l'autre pour ${permission}.`);
    }
    result.set(permission!, roles);
  }
  return result;
}

describe('catalogue des permissions de wallet (ADR-065)', () => {
  it('cinq permissions de lecture de la finance, au format d’identity et de la gateway', () => {
    expect(CATALOG.service).toBe('wallet');
    expect(CATALOG.version).toBeGreaterThanOrEqual(1);
    expect(codes).toEqual([
      'wallet.platform_wallet.read',
      'wallet.transactions.read',
      'wallet.transactions.export',
      'wallet.transactions.read_cleaning',
      'wallet.transactions.read_recovery',
    ]);
    expect(codes).toEqual([
      FINANCE_PERMISSIONS.platformWallet,
      FINANCE_PERMISSIONS.transactions,
      FINANCE_PERMISSIONS.export,
      ...Object.values(FINANCE_PERMISSIONS.activity),
    ]);
    for (const permission of CATALOG.permissions) {
      // <service>.<module>.<action> : motif d'identity, sans chiffre comme l'exige la gateway.
      expect(permission.code).toMatch(/^wallet(\.[a-z_]+){2}$/);
      expect(permission.description.trim().length).toBeGreaterThan(10);
    }
  });

  it('chaque permission est exigée par une route de la gateway, et inversement', () => {
    expect(routePermissions()).toEqual([...codes].sort());
  });

  it('rôles livrés par défaut : la finance lit tout, un admin de métier ne lit que son activité', () => {
    const permissionsOf = (code: string) => CATALOG.roles.find((role) => role.code === code)?.permissions;
    expect(CATALOG.roles.map((role) => role.code)).toEqual([
      'finance_officer',
      'cleaning_admin',
      'recovery_admin',
    ]);
    expect(permissionsOf('finance_officer')).toEqual(codes);
    expect(permissionsOf('cleaning_admin')).toEqual(['wallet.transactions.read_cleaning']);
    expect(permissionsOf('recovery_admin')).toEqual(['wallet.transactions.read_recovery']);
    // super_admin reçoit toutes les permissions d'identity : il n'est jamais déclaré par un service.
    expect(CATALOG.roles.map((role) => role.code)).not.toContain('super_admin');
    for (const role of CATALOG.roles) {
      // Tout rôle du back-office exige la double authentification (règle d'identity).
      expect(role).toMatchObject({ backofficeAccess: true, requiresMfa: true, scopeType: 'domain' });
      expect(role.permissions.filter((code) => !codes.includes(code))).toEqual([]);
    }
  });

  it('chaque permission va aux rôles par défaut écrits dans le contrat', () => {
    const contract = contractDefaultRoles();
    expect([...contract.keys()].sort()).toEqual([...codes].sort());
    for (const [permission, roles] of contract) {
      const holders = CATALOG.roles
        .filter((candidate) => candidate.permissions.includes(permission))
        .map((candidate) => candidate.code)
        .sort();
      expect({ permission, roles: holders }).toEqual({ permission, roles });
    }
  });
});
