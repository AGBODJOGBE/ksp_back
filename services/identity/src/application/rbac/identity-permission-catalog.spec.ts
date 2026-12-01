import { isPermissionCode, permissionService } from '../../domain/role/permission';
import { INITIAL_BACKOFFICE_ROLES } from '../../domain/role/role';
import { InMemoryRbac } from '../testing/rbac-fakes';
import { RegisterCatalogUseCase } from './catalog.use-cases';
import { IDENTITY_PERMISSION_CATALOG } from './identity-permission-catalog';

const ALL = [
  'identity.customer.read',
  'identity.customer.read_billing',
  'identity.customer.read_cleaning',
  'identity.customer.read_contact',
  'identity.customer.read_recovery',
  'identity.customer.read_wallet',
];

function setup() {
  let seq = 0;
  const rbac = new InMemoryRbac();
  // Rôles du back-office tels que la migration 0004 les a enregistrés : aucune permission cochée.
  for (const role of INITIAL_BACKOFFICE_ROLES) {
    rbac.addRole({ code: role.code, service: role.service, scopeType: role.scopeType });
  }
  const register = new RegisterCatalogUseCase(
    rbac,
    { next: () => `0192f1c4-0000-7000-8000-${String(++seq).padStart(12, '0')}` },
    { now: () => new Date('2026-11-27T10:00:00Z') },
  );
  return { rbac, register };
}

describe('catalogue des permissions d’identity', () => {
  it('ne déclare que des permissions d’identity, bien formées et sans doublon', () => {
    const codes = IDENTITY_PERMISSION_CATALOG.permissions.map((permission) => permission.code);
    expect([...codes].sort()).toEqual(ALL);
    for (const code of codes) {
      expect(isPermissionCode(code)).toBe(true);
      expect(permissionService(code)).toBe('identity');
    }
    for (const permission of IDENTITY_PERMISSION_CATALOG.permissions) {
      expect(permission.description.length).toBeGreaterThan(10);
    }
  });

  it('est accepté par RegisterCatalog, et rejouable sans effet', async () => {
    const { rbac, register } = setup();
    const first = await register.execute('identity', IDENTITY_PERMISSION_CATALOG);
    expect(first).toEqual({ permissionsAdded: 6, permissionsRetired: 0, rolesCreated: 0 });
    expect((await rbac.permissions({ service: 'identity', includeRetired: false })).length).toBe(6);
    const again = await register.execute('identity', IDENTITY_PERMISSION_CATALOG);
    expect(again).toEqual({ permissionsAdded: 0, permissionsRetired: 0, rolesCreated: 0 });
  });

  it('décision du 27/11/2026 : la finance voit tout, un administrateur de métier son bloc', async () => {
    const { rbac, register } = setup();
    await register.execute('identity', IDENTITY_PERMISSION_CATALOG);
    const permissionsOf = (code: string) => [...(rbac.roleRows.get(code)?.permissions ?? [])].sort();
    expect(permissionsOf('finance_officer')).toEqual(ALL);
    expect(permissionsOf('cleaning_admin')).toEqual([
      'identity.customer.read',
      'identity.customer.read_cleaning',
    ]);
    expect(permissionsOf('recovery_admin')).toEqual([
      'identity.customer.read',
      'identity.customer.read_recovery',
    ]);
    // Les autres rôles du back-office ne reçoivent rien ; super_admin a tout le catalogue d'office.
    for (const code of ['support_agent', 'cleaning_supervisor', 'recovery_agent', 'super_admin']) {
      expect(permissionsOf(code)).toEqual([]);
    }
    // Chaque ajout est tracé, avec le service pour auteur.
    expect(rbac.audit.map((entry) => [entry.actorId, entry.action, entry.entityId])).toEqual([
      ['identity', 'role.default_permissions_added', 'finance_officer'],
      ['identity', 'role.default_permissions_added', 'cleaning_admin'],
      ['identity', 'role.default_permissions_added', 'recovery_admin'],
    ]);
  });

  it('un rôle déjà modifié au back-office n’est pas complété (R-RB-02)', async () => {
    const { rbac, register } = setup();
    const role = rbac.roleRows.get('cleaning_admin');
    if (role) role.updatedAt = new Date('2026-11-21T08:00:00Z');
    await register.execute('identity', IDENTITY_PERMISSION_CATALOG);
    expect(rbac.roleRows.get('cleaning_admin')?.permissions).toEqual([]);
  });
});
