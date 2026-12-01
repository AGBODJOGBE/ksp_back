import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReadinessRegistry } from '@ksp/platform';
import { Client, Pool } from 'pg';
import { RegisterCatalogUseCase } from '../src/application/rbac/catalog.use-cases';
import { IDENTITY_PERMISSION_CATALOG } from '../src/application/rbac/identity-permission-catalog';
import { PrismaAccountAdminRepository } from '../src/infrastructure/account-admin/prisma-account-admin.repository';
import { PrismaCustomerRepository } from '../src/infrastructure/customer/prisma-customer.repository';
import { PrismaOrganizationRepository } from '../src/infrastructure/organization/prisma-organization.repository';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { PrismaRbacRepository } from '../src/infrastructure/rbac/prisma-rbac.repository';

/**
 * Test d'intégration contre un vrai PostgreSQL : lectures de la fiche client (recherche de clients
 * sans le personnel, identité, organisations, trace de lecture) et catalogue des permissions
 * d'identity enregistré sur les rôles livrés par les migrations.
 * Ignoré si TEST_DATABASE_URL n'est pas défini (la CI le fournit).
 */
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const id = (suffix: string) => `0192f1c4-7a2b-7c3d-8e4f-${suffix.padStart(12, '0')}`;
// Identifiants croissants : l'ordre de création est celui des suffixes.
const AWA = id('c001');
const KOFFI = id('c002');
const GONE = id('c003');
const AGENT = id('c004');
const FORMER_STAFF = id('c005');
const FINANCE = id('f001');
const BENIN_PROPRE = id('a1');
const HOTEL = id('a2');
const REJECTED = id('a3');

describeWithDatabase('PrismaCustomerRepository (PostgreSQL)', () => {
  const schema = `identity_customer_${Date.now()}`;
  let pool: Pool;
  let prisma: PrismaService;
  let customers: PrismaCustomerRepository;
  let seq = 100;
  const uuid = () => id(String(++seq));

  const roleId = async (code: string): Promise<string> => {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM roles WHERE code = $1', [code]);
    return rows[0]!.id;
  };
  const assign = async (userId: string, code: string, revoked = false) =>
    pool.query(
      `INSERT INTO role_assignments (id, user_id, role_id, scope_type, scope_id, granted_at, revoked_at)
       VALUES ($1, $2, $3, 'domain', 'x', now(), $4)`,
      [uuid(), userId, await roleId(code), revoked ? new Date() : null],
    );
  const person = async (
    userId: string,
    firstName: string | null,
    lastName: string | null,
    phone: string | null,
    extra: { status?: string; email?: string; verified?: boolean; deletion?: [string, string] } = {},
  ) => {
    await pool.query(
      `INSERT INTO users (id, status, first_name, last_name, updated_at, created_at, email, email_verified_at,
                          deletion_requested_at, deletion_scheduled_for)
       VALUES ($1, $2::"UserStatus", $3, $4, now(), '2026-10-19T12:00:00Z', $5, $6, $7, $8)`,
      [
        userId,
        extra.status ?? 'active',
        firstName,
        lastName,
        extra.email ?? null,
        extra.verified ? '2026-10-20T08:00:00Z' : null,
        extra.deletion?.[0] ?? null,
        extra.deletion?.[1] ?? null,
      ],
    );
    if (phone) {
      await pool.query(
        `INSERT INTO user_phones (id, user_id, phone_e164, is_primary) VALUES ($1, $2, $3, true)`,
        [uuid(), userId, phone],
      );
    }
  };
  const organization = (organizationId: string, legalName: string, ifu: string, status: string) =>
    pool.query(
      `INSERT INTO organizations (id, legal_name, address, ifu, status, created_by, created_at, updated_at)
       VALUES ($1, $2, 'Cotonou', $3, $4::"OrganizationStatus", $5, '2026-10-27T10:00:00Z', now())`,
      [organizationId, legalName, ifu, status, AWA],
    );
  const member = (organizationId: string, userId: string, role: string, removed = false) =>
    pool.query(
      `INSERT INTO organization_members (id, organization_id, user_id, role, joined_at, removed_at)
       VALUES ($1, $2, $3, $4::"OrgRole", '2026-10-27T10:00:00Z', $5)`,
      [uuid(), organizationId, userId, role, removed ? new Date() : null],
    );

  beforeAll(async () => {
    const admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    for (const migration of readdirSync(MIGRATIONS)
      .filter((name) => /^\d{4}_/.test(name))
      .sort()) {
      await pool.query(readFileSync(join(MIGRATIONS, migration, 'migration.sql'), 'utf8'));
    }
    const url = new URL(databaseUrl as string);
    url.searchParams.set('schema', schema);
    process.env.DATABASE_URL = url.toString();
    prisma = new PrismaService(new ReadinessRegistry());
    await prisma.$connect();
    customers = new PrismaCustomerRepository(prisma, new PrismaOrganizationRepository(prisma));

    await person(AWA, 'Awa', 'Dossou', '+2290197000045', { email: 'awa.dossou@exemple.bj', verified: true });
    await person(KOFFI, 'Koffi', 'Dossou', '+2290197000099', {
      status: 'deletion_pending',
      deletion: ['2026-11-20T08:00:00Z', '2026-12-20T08:00:00Z'],
    });
    await person(GONE, 'Ancien', 'Dossou', null, { status: 'deleted' });
    await person(AGENT, 'Rachid', 'Dossou', '+2290197000003');
    await person(FORMER_STAFF, 'Sena', 'Dossou', '+2290197000004');
    await person(FINANCE, 'Afi', 'Dossou', '+2290197000001');
    // Agent de terrain : son rôle n'ouvre pas le back-office, il reste un client.
    await assign(AGENT, 'cleaning_agent');
    await assign(FORMER_STAFF, 'cleaning_admin', true);
    await assign(FINANCE, 'finance_officer');
    await organization(BENIN_PROPRE, 'SARL Bénin Propre', '3201912345678', 'active');
    await organization(HOTEL, 'Hôtel du Lac', '3201800000001', 'suspended');
    await organization(REJECTED, 'Propre et Net', '4000000000001', 'rejected');
    await member(BENIN_PROPRE, AWA, 'org_admin');
    await member(BENIN_PROPRE, KOFFI, 'org_viewer');
    await member(HOTEL, AWA, 'org_member');
    await member(REJECTED, AWA, 'org_admin', true);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  const byName = (words: string[], limit = 20, cursor: string | null = null) =>
    customers.searchPeople({ query: { kind: 'name', words }, limit, cursor });

  it('personnes par nom : ni compte supprimé, ni personnel en poste ; les plus récents d’abord', async () => {
    const page = await byName(['dossou']);
    expect(page.items.map((item) => item.id)).toEqual([FORMER_STAFF, AGENT, KOFFI, AWA]);
    expect(page.nextCursor).toBeNull();
    expect(page.items.at(-1)).toEqual({
      id: AWA,
      status: 'active',
      firstName: 'Awa',
      lastName: 'Dossou',
      phoneE164: '+2290197000045',
      email: 'awa.dossou@exemple.bj',
      emailVerifiedAt: new Date('2026-10-20T08:00:00Z'),
      createdAt: new Date('2026-10-19T12:00:00Z'),
      suspendedAt: null,
      suspensionReason: null,
      deletionRequestedAt: null,
      deletionScheduledFor: null,
    });
    // Chaque mot dans le prénom ou le nom.
    expect((await byName(['dos', 'koffi'])).items.map((item) => item.id)).toEqual([KOFFI]);
    expect((await byName(['afi'])).items).toEqual([]);
  });

  it('personnes : page par curseur', async () => {
    const first = await byName(['dossou'], 3);
    expect(first.items.map((item) => item.id)).toEqual([FORMER_STAFF, AGENT, KOFFI]);
    expect(first.nextCursor).toBe(KOFFI);
    const next = await byName(['dossou'], 3, first.nextCursor);
    expect(next.items.map((item) => item.id)).toEqual([AWA]);
    expect(next.nextCursor).toBeNull();
  });

  it('personne par numéro complet, ancienne forme comprise ; jamais le personnel', async () => {
    const byPhone = (e164: string) =>
      customers.searchPeople({ query: { kind: 'phone', e164 }, limit: 20, cursor: null });
    expect((await byPhone('+2290197000045')).items.map((item) => item.id)).toEqual([AWA]);
    expect((await byPhone('+2290197000001')).items).toEqual([]);
  });

  it('organisations par début d’IFU ou raison sociale, tous états confondus', async () => {
    const search = (query: Parameters<typeof customers.searchOrganizations>[0]['query'], limit = 20) =>
      customers.searchOrganizations({ query, limit, cursor: null });
    expect((await search({ kind: 'ifu', digits: '3201912345678' })).items.map((item) => item.id)).toEqual([
      BENIN_PROPRE,
    ]);
    expect((await search({ kind: 'ifu', digits: '3201' })).items.map((item) => item.id)).toEqual([
      HOTEL,
      BENIN_PROPRE,
    ]);
    const byName = await search({ kind: 'name', text: 'PROPRE' });
    expect(byName.items.map((item) => [item.id, item.status])).toEqual([
      [REJECTED, 'rejected'],
      [BENIN_PROPRE, 'active'],
    ]);
    const page = await search({ kind: 'name', text: 'propre' }, 1);
    expect(page.nextCursor).toBe(REJECTED);
    const next = await customers.searchOrganizations({
      query: { kind: 'name', text: 'propre' },
      limit: 1,
      cursor: page.nextCursor,
    });
    expect(next.items.map((item) => item.id)).toEqual([BENIN_PROPRE]);
    expect(next.nextCursor).toBeNull();
  });

  it('fiche d’une personne : client seulement ; personnel, compte supprimé ou inconnu introuvables', async () => {
    expect(await customers.findPerson(KOFFI)).toMatchObject({
      id: KOFFI,
      status: 'deletion_pending',
      email: null,
      emailVerifiedAt: null,
      deletionRequestedAt: new Date('2026-11-20T08:00:00Z'),
      deletionScheduledFor: new Date('2026-12-20T08:00:00Z'),
    });
    expect(await customers.findPerson(AGENT)).toMatchObject({ id: AGENT });
    expect(await customers.findPerson(FORMER_STAFF)).toMatchObject({ id: FORMER_STAFF });
    expect(await customers.findPerson(FINANCE)).toBeNull();
    expect(await customers.findPerson(GONE)).toBeNull();
    expect(await customers.findPerson(id('ffff'))).toBeNull();
  });

  it('organisations d’une personne : appartenances actives, avec le rôle et la date d’entrée', async () => {
    expect(await customers.memberships(AWA)).toEqual([
      {
        organizationId: HOTEL,
        legalName: 'Hôtel du Lac',
        status: 'suspended',
        role: 'org_member',
        joinedAt: new Date('2026-10-27T10:00:00Z'),
      },
      {
        organizationId: BENIN_PROPRE,
        legalName: 'SARL Bénin Propre',
        status: 'active',
        role: 'org_admin',
        joinedAt: new Date('2026-10-27T10:00:00Z'),
      },
    ]);
    expect(await customers.memberships(AGENT)).toEqual([]);
  });

  it('organisation et membres actifs', async () => {
    expect(await customers.findOrganization(BENIN_PROPRE)).toMatchObject({
      id: BENIN_PROPRE,
      legalName: 'SARL Bénin Propre',
      ifu: '3201912345678',
      status: 'active',
      createdBy: AWA,
    });
    expect(await customers.findOrganization(id('ffff'))).toBeNull();
    const members = await customers.members(BENIN_PROPRE);
    expect(members.map((each) => [each.userId, each.role, each.phoneE164]).sort()).toEqual(
      [
        [AWA, 'org_admin', '+2290197000045'],
        [KOFFI, 'org_viewer', '+2290197000099'],
      ].sort(),
    );
    expect(await customers.members(REJECTED)).toEqual([]);
  });

  it('lecture tracée au journal d’audit : qui, quel client, quand ; aucune donnée personnelle', async () => {
    const at = new Date('2026-11-27T10:00:00Z');
    await customers.recordFileRead({ id: uuid(), actorId: FINANCE, kind: 'person', subjectId: AWA, at });
    await customers.recordFileRead({
      id: uuid(),
      actorId: FINANCE,
      kind: 'organization',
      subjectId: BENIN_PROPRE,
      at,
    });
    const { rows } = await pool.query(
      `SELECT actor_id, action, entity_type, entity_id, at, details FROM audit_log
        WHERE action = 'customer.file_read' ORDER BY entity_id`,
    );
    expect(rows).toEqual(
      [
        {
          actor_id: FINANCE,
          action: 'customer.file_read',
          entity_type: 'customer_file',
          entity_id: BENIN_PROPRE,
          at,
          details: { kind: 'organization' },
        },
        {
          actor_id: FINANCE,
          action: 'customer.file_read',
          entity_type: 'customer_file',
          entity_id: AWA,
          at,
          details: { kind: 'person' },
        },
      ].sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1)),
    );
    expect(JSON.stringify(rows)).not.toMatch(/Dossou|\+229|exemple\.bj/);
    // L'historique du compte (administration des comptes) ne reçoit pas les lectures.
    expect(await new PrismaAccountAdminRepository(prisma).history(AWA, 50)).toEqual([]);
  });

  it('catalogue d’identity : enregistré sur les rôles des migrations, rejouable sans effet', async () => {
    const rbac = new PrismaRbacRepository(prisma);
    const register = new RegisterCatalogUseCase(rbac, { next: uuid }, { now: () => new Date() });
    const first = await register.execute('identity', IDENTITY_PERMISSION_CATALOG);
    expect(first).toEqual({ permissionsAdded: 6, permissionsRetired: 0, rolesCreated: 0 });
    const permissionsOf = async (code: string) => {
      const { rows } = await pool.query<{ permission_code: string }>(
        `SELECT rp.permission_code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
          WHERE r.code = $1 AND rp.permission_code LIKE 'identity.%' ORDER BY 1`,
        [code],
      );
      return rows.map((row) => row.permission_code);
    };
    expect(await permissionsOf('finance_officer')).toEqual([
      'identity.customer.read',
      'identity.customer.read_billing',
      'identity.customer.read_cleaning',
      'identity.customer.read_contact',
      'identity.customer.read_recovery',
      'identity.customer.read_wallet',
    ]);
    expect(await permissionsOf('cleaning_admin')).toEqual([
      'identity.customer.read',
      'identity.customer.read_cleaning',
    ]);
    expect(await permissionsOf('recovery_admin')).toEqual([
      'identity.customer.read',
      'identity.customer.read_recovery',
    ]);
    expect(await permissionsOf('support_agent')).toEqual([]);
    // Les rôles restent ceux de leur service : identity ne s'approprie pas finance_officer.
    const { rows } = await pool.query<{ service: string }>(
      `SELECT service FROM roles WHERE code = 'finance_officer'`,
    );
    expect(rows[0]?.service).toBe('wallet');
    const again = await register.execute('identity', IDENTITY_PERMISSION_CATALOG);
    expect(again).toEqual({ permissionsAdded: 0, permissionsRetired: 0, rolesCreated: 0 });
  });
});
