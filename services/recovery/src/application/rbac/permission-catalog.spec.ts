import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PARTNER_PERMISSION } from '../shared/access';
import { RECOVERY_PERMISSION_CATALOG as CATALOG } from './permission-catalog';

/**
 * Catalogue des permissions du Recouvrement (ADR-057, ADR-060 décision 13) : comparé aux routes de la
 * gateway et au contrat OpenAPI, qui font foi. Les deux fichiers sont lus comme du texte : recovery ne
 * dépend pas du code de la gateway.
 */
const REPOSITORY = join(__dirname, '..', '..', '..', '..', '..');
const GATEWAY_ROUTES = join(REPOSITORY, 'services/gateway/src/domain/routing/recovery-routes.ts');
const OPENAPI = join(REPOSITORY, 'contracts/openapi/ksp-api.v1.yaml');

describe('catalogue des permissions du Recouvrement (ADR-057)', () => {
  it('une permission de terrain, cochée pour les deux rôles partenaires, sans back-office ni double authentification', () => {
    expect(CATALOG.service).toBe('recovery');
    expect(CATALOG.version).toBeGreaterThanOrEqual(1);
    expect(CATALOG.permissions.map((permission) => permission.code)).toEqual([PARTNER_PERMISSION]);
    expect(PARTNER_PERMISSION).toMatch(/^recovery\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
    expect(CATALOG.roles.map((role) => role.code)).toEqual(['recovery_bailiff', 'recovery_lawyer']);
    for (const role of CATALOG.roles) {
      expect(role).toMatchObject({
        scopeType: 'domain',
        requiresMfa: false,
        backofficeAccess: false,
        sensitive: false,
        permissions: [PARTNER_PERMISSION],
      });
    }
  });

  it('exigée par la gateway sur toutes les routes partenaires et seulement elles ; rôles par défaut au contrat', () => {
    const routes = readFileSync(GATEWAY_ROUTES, 'utf8');
    expect(routes).toContain(`const PARTNER_PERMISSION = '${PARTNER_PERMISSION}';`);
    const partnerRoutes = [
      ...routes.matchAll(/path: '(\/api\/v1\/recovery\/partner\/[^']*)',[\s\S]*?access: \{([^}]*)\}/g),
    ];
    expect(partnerRoutes.length).toBe(6);
    for (const [, path, access] of partnerRoutes) {
      expect({ path, access: access!.trim() }).toEqual({
        path,
        access: "level: 'authenticated', permission: PARTNER_PERMISSION",
      });
    }
    const contract = readFileSync(OPENAPI, 'utf8');
    const declared = [
      ...contract.matchAll(
        /x-ksp-permission: (recovery\.\S+)\r?\n\s+x-ksp-default-roles:((?:\r?\n\s+- \S+)+)/g,
      ),
    ];
    expect(declared).toHaveLength(6);
    for (const [, permission, roles] of declared) {
      expect(permission).toBe(PARTNER_PERMISSION);
      expect([...roles!.matchAll(/- (\S+)/g)].map(([, code]) => code)).toEqual(
        CATALOG.roles.map((role) => role.code),
      );
    }
  });
});
