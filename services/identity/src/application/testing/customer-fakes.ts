/**
 * Doublure en mémoire des lectures de la fiche client : mêmes règles que le dépôt réel (personnel et
 * comptes supprimés exclus, ordre décroissant des identifiants, page par curseur).
 */
import { phoneLookupForms } from '@ksp/platform';
import { type Organization } from '../../domain/organization/organization';
import { type OrganizationQuery, type PersonQuery } from '../../domain/customer/customer';
import {
  type CustomerFileRead,
  type CustomerMembershipView,
  type CustomerPage,
  type CustomerPersonView,
  type CustomerRepository,
} from '../customer/customer.ports';
import { type OrganizationMemberView } from '../organization/organization.ports';

function page<T extends { id: string }>(matches: T[], limit: number, cursor: string | null): CustomerPage<T> {
  const sorted = matches.filter((item) => !cursor || item.id < cursor).sort((a, b) => (a.id < b.id ? 1 : -1));
  const items = sorted.slice(0, limit);
  return { items, nextCursor: sorted.length > limit ? (items.at(-1)?.id ?? null) : null };
}

export class InMemoryCustomers implements CustomerRepository {
  readonly people = new Map<string, CustomerPersonView>();
  /** Comptes qui portent un rôle actif du back-office. */
  readonly staff = new Set<string>();
  readonly organizations = new Map<string, Organization>();
  readonly membersOf = new Map<string, OrganizationMemberView[]>();
  readonly reads: CustomerFileRead[] = [];

  addPerson(person: Partial<CustomerPersonView> & { id: string }): CustomerPersonView {
    const full: CustomerPersonView = {
      status: 'active',
      firstName: null,
      lastName: null,
      phoneE164: null,
      email: null,
      emailVerifiedAt: null,
      createdAt: new Date('2026-10-01T08:00:00Z'),
      suspendedAt: null,
      suspensionReason: null,
      deletionRequestedAt: null,
      deletionScheduledFor: null,
      ...person,
    };
    this.people.set(full.id, full);
    return full;
  }

  addOrganization(organization: Partial<Organization> & { id: string; legalName: string; ifu: string }) {
    const full: Organization = {
      address: 'Cotonou',
      rccm: null,
      billingEmail: null,
      status: 'active',
      createdBy: '0192f1c4-0000-7000-8000-00000000c001',
      createdAt: new Date('2026-10-27T10:00:00Z'),
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: null,
      suspendedAt: null,
      suspensionReason: null,
      ...organization,
    };
    this.organizations.set(full.id, full);
    return full;
  }

  private isCustomer(person: CustomerPersonView): boolean {
    return person.status !== 'deleted' && !this.staff.has(person.id);
  }

  async searchPeople(search: {
    query: PersonQuery;
    limit: number;
    cursor: string | null;
  }): Promise<CustomerPage<CustomerPersonView>> {
    const { query } = search;
    const matches = [...this.people.values()]
      .filter((person) => this.isCustomer(person))
      .filter((person) =>
        query.kind === 'phone'
          ? phoneLookupForms(query.e164).includes(person.phoneE164 ?? '')
          : query.words.every((word) =>
              [person.firstName, person.lastName].some((name) =>
                name?.toLowerCase().includes(word.toLowerCase()),
              ),
            ),
      );
    return page(matches, search.limit, search.cursor);
  }

  async searchOrganizations(search: {
    query: OrganizationQuery;
    limit: number;
    cursor: string | null;
  }): Promise<CustomerPage<Organization>> {
    const { query } = search;
    const matches = [...this.organizations.values()].filter((organization) =>
      query.kind === 'ifu'
        ? organization.ifu.startsWith(query.digits)
        : organization.legalName.toLowerCase().includes(query.text.toLowerCase()),
    );
    return page(matches, search.limit, search.cursor);
  }

  async findPerson(userId: string): Promise<CustomerPersonView | null> {
    const person = this.people.get(userId);
    return person && this.isCustomer(person) ? person : null;
  }

  async memberships(userId: string): Promise<CustomerMembershipView[]> {
    return [...this.membersOf.entries()]
      .flatMap(([organizationId, members]) => {
        const organization = this.organizations.get(organizationId);
        const member = members.find((each) => each.userId === userId);
        return organization && member
          ? [
              {
                organizationId,
                legalName: organization.legalName,
                status: organization.status,
                role: member.role,
                joinedAt: member.joinedAt,
              },
            ]
          : [];
      })
      .sort((a, b) => (a.organizationId < b.organizationId ? 1 : -1));
  }

  async findOrganization(organizationId: string): Promise<Organization | null> {
    return this.organizations.get(organizationId) ?? null;
  }

  async members(organizationId: string): Promise<OrganizationMemberView[]> {
    return this.membersOf.get(organizationId) ?? [];
  }

  async recordFileRead(read: CustomerFileRead): Promise<void> {
    this.reads.push(read);
  }
}
