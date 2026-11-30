import { phoneLookupForms } from '@ksp/platform';
import { Injectable } from '@nestjs/common';
import {
  type CustomerFileRead,
  type CustomerMembershipView,
  type CustomerPage,
  type CustomerPersonView,
  type CustomerRepository,
} from '../../application/customer/customer.ports';
import { type OrganizationMemberView } from '../../application/organization/organization.ports';
import { type OrganizationQuery, type PersonQuery } from '../../domain/customer/customer';
import { type Organization } from '../../domain/organization/organization';
import { Prisma } from '../../../prisma/generated';
import { PrismaOrganizationRepository } from '../organization/prisma-organization.repository';
import { PrismaService } from '../prisma/prisma.service';

const PERSON_SELECT = {
  id: true,
  status: true,
  firstName: true,
  lastName: true,
  email: true,
  emailVerifiedAt: true,
  createdAt: true,
  suspendedAt: true,
  suspensionReason: true,
  deletionRequestedAt: true,
  deletionScheduledFor: true,
  phones: { where: { isPrimary: true }, select: { phoneE164: true }, take: 1 },
} as const;

type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;

function toPerson({ phones, ...row }: PersonRow): CustomerPersonView {
  return { ...row, phoneE164: phones[0]?.phoneE164 ?? null };
}

/**
 * Un client : compte non supprimé, sans rôle actif qui ouvre le back-office. Un agent de terrain ou
 * un partenaire (huissier, avocat) reste un client : son rôle n'ouvre pas le back-office.
 */
const CUSTOMER: Prisma.UserWhereInput = {
  status: { not: 'deleted' },
  roleAssignments: { none: { revokedAt: null, role: { backofficeAccess: true } } },
};

const ORGANIZATION_SELECT = {
  id: true,
  legalName: true,
  address: true,
  ifu: true,
  rccm: true,
  billingEmail: true,
  status: true,
  createdBy: true,
  createdAt: true,
  reviewedBy: true,
  reviewedAt: true,
  rejectionReason: true,
  suspendedAt: true,
  suspensionReason: true,
} as const;

/** Action écrite dans le journal d'audit pour chaque fiche lue avec les coordonnées complètes. */
export const CUSTOMER_FILE_READ_ACTION = 'customer.file_read';
/** Type d'entité des lectures : distinct de « user », dont le journal est l'historique du compte. */
export const CUSTOMER_FILE_ENTITY = 'customer_file';

/** Lectures de la fiche client, en base identity (aucune donnée recopiée, aucune table propre). */
@Injectable()
export class PrismaCustomerRepository implements CustomerRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: PrismaOrganizationRepository,
  ) {}

  async searchPeople(search: {
    query: PersonQuery;
    limit: number;
    cursor: string | null;
  }): Promise<CustomerPage<CustomerPersonView>> {
    const filters: Prisma.UserWhereInput[] = [CUSTOMER];
    if (search.cursor) filters.push({ id: { lt: search.cursor } });
    const { query } = search;
    if (query.kind === 'phone') {
      filters.push({ phones: { some: { phoneE164: { in: phoneLookupForms(query.e164) } } } });
    } else {
      for (const word of query.words) {
        filters.push({
          OR: [
            { firstName: { contains: word, mode: 'insensitive' } },
            { lastName: { contains: word, mode: 'insensitive' } },
          ],
        });
      }
    }
    const rows = await this.prisma.user.findMany({
      where: { AND: filters },
      orderBy: { id: 'desc' },
      take: search.limit + 1,
      select: PERSON_SELECT,
    });
    const items = rows.slice(0, search.limit).map(toPerson);
    return { items, nextCursor: rows.length > search.limit ? (items.at(-1)?.id ?? null) : null };
  }

  async searchOrganizations(search: {
    query: OrganizationQuery;
    limit: number;
    cursor: string | null;
  }): Promise<CustomerPage<Organization>> {
    const { query } = search;
    const rows = await this.prisma.organization.findMany({
      where: {
        ...(search.cursor ? { id: { lt: search.cursor } } : {}),
        ...(query.kind === 'ifu'
          ? { ifu: { startsWith: query.digits } }
          : { legalName: { contains: query.text, mode: 'insensitive' } }),
      },
      orderBy: { id: 'desc' },
      take: search.limit + 1,
      select: ORGANIZATION_SELECT,
    });
    const items = rows.slice(0, search.limit);
    return { items, nextCursor: rows.length > search.limit ? (items.at(-1)?.id ?? null) : null };
  }

  async findPerson(userId: string): Promise<CustomerPersonView | null> {
    const row = await this.prisma.user.findFirst({
      where: { AND: [{ id: userId }, CUSTOMER] },
      select: PERSON_SELECT,
    });
    return row ? toPerson(row) : null;
  }

  async memberships(userId: string): Promise<CustomerMembershipView[]> {
    const rows = await this.prisma.organizationMember.findMany({
      where: { userId, removedAt: null },
      orderBy: { organizationId: 'desc' },
      select: {
        role: true,
        joinedAt: true,
        organization: { select: { id: true, legalName: true, status: true } },
      },
    });
    return rows.map((row) => ({
      organizationId: row.organization.id,
      legalName: row.organization.legalName,
      status: row.organization.status,
      role: row.role,
      joinedAt: row.joinedAt,
    }));
  }

  findOrganization(organizationId: string): Promise<Organization | null> {
    return this.organizations.findById(organizationId);
  }

  members(organizationId: string): Promise<OrganizationMemberView[]> {
    return this.organizations.members(organizationId);
  }

  async recordFileRead(read: CustomerFileRead): Promise<void> {
    await this.prisma.auditEntry.create({
      data: {
        id: read.id,
        actorId: read.actorId,
        action: CUSTOMER_FILE_READ_ACTION,
        entityType: CUSTOMER_FILE_ENTITY,
        entityId: read.subjectId,
        at: read.at,
        // Ni nom, ni numéro, ni adresse : seulement le genre de fiche lue.
        details: { kind: read.kind },
      },
    });
  }
}
