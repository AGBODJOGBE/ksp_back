import { AppError, permissionZones, requireRecentMfa, requireUser, type UserContext } from '@ksp/platform';
import {
  CUSTOMER_READ,
  CUSTOMER_READ_CONTACT,
  type CustomerKind,
  displayName,
  parseOrganizationQuery,
  parsePersonQuery,
} from '../../domain/customer/customer';
import { type Organization, type OrganizationStatus } from '../../domain/organization/organization';
import { EmailAddress } from '../../domain/user/email-address';
import { PhoneNumber } from '../../domain/user/phone-number';
import { accountAdminErrors } from '../account-admin/account-admin-errors';
import { isUuid } from '../context/active-contexts';
import { BACKOFFICE_MFA_MAX_AGE_SECONDS } from '../organization/organization-admin.use-cases';
import { organizationErrors } from '../organization/organization-errors';
import { type OrganizationMemberView } from '../organization/organization.ports';
import { type UserStatusName } from '../session/session.ports';
import { type Clock, type IdGenerator } from '../shared/system.ports';
import {
  type CustomerMembershipView,
  type CustomerPersonView,
  type CustomerRepository,
} from './customer.ports';

/**
 * Fiche client du back-office : recherche d'un client et lecture de son identité. La gateway filtre
 * déjà selon son manifeste ; identity revérifie toujours la permission et la double authentification
 * faite pendant la session du back-office. Les coordonnées (téléphone, e-mail) ne sortent en entier
 * qu'avec la permission identity.customer.read_contact, et chaque fiche lue ainsi est tracée.
 */

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

export interface CustomerReader {
  actorId: string;
  /** Téléphone et e-mail rendus en entier. */
  fullContact: boolean;
}

/** Permission valable partout ou dans au moins une commune : un client n'a pas de zone. */
function holds(user: UserContext, permission: string): boolean {
  const zones = permissionZones(user, permission);
  return zones === 'all' || zones.length > 0;
}

/** Lecteur des fiches client : permission de lecture et double authentification de la session. */
export function requireCustomerReader(): CustomerReader {
  const user = requireUser();
  if (!holds(user, CUSTOMER_READ)) {
    throw AppError.forbidden('AUTH_FORBIDDEN', "Vous n'avez pas les droits nécessaires pour cette action.", {
      permission: CUSTOMER_READ,
    });
  }
  requireRecentMfa(BACKOFFICE_MFA_MAX_AGE_SECONDS);
  return { actorId: user.userId, fullContact: holds(user, CUSTOMER_READ_CONTACT) };
}

/** Numéro présenté au lecteur : complet s'il en a le droit, masqué pour tous. */
function presentPhone(
  phoneE164: string | null,
  reader: CustomerReader,
): { phoneE164: string | null; phoneMasked: string | null } {
  const phone = phoneE164 ? PhoneNumber.parse(phoneE164) : null;
  return { phoneE164: reader.fullContact ? phoneE164 : null, phoneMasked: phone?.masked() ?? null };
}

/** Une ligne de la recherche : une personne ou une organisation. */
export interface CustomerSummaryOutput {
  kind: CustomerKind;
  id: string;
  /** Prénom et nom, ou raison sociale ; null tant que le profil d'une personne est vide. */
  name: string | null;
  phoneE164: string | null;
  phoneMasked: string | null;
  status: UserStatusName | OrganizationStatus;
  createdAt: Date;
  /** Organisation seulement. */
  ifu: string | null;
}

export class SearchCustomersUseCase {
  constructor(private readonly customers: CustomerRepository) {}

  async execute(input: {
    query: string;
    kind: CustomerKind;
    limit: number;
    cursor: string;
  }): Promise<{ items: CustomerSummaryOutput[]; nextCursor: string | null }> {
    const reader = requireCustomerReader();
    const limit = input.limit > 0 ? Math.min(input.limit, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
    // Un curseur illisible repart du début : il ne vient que d'une page précédente.
    const cursor = input.cursor && isUuid(input.cursor) ? input.cursor : null;

    if (input.kind === 'organization') {
      const query = parseOrganizationQuery(input.query);
      if (!query) {
        throw accountAdminErrors.invalid(
          'query',
          'Saisissez au moins 2 caractères de la raison sociale, ou le début de l’IFU (13 chiffres au plus).',
        );
      }
      const page = await this.customers.searchOrganizations({ query, limit, cursor });
      return {
        items: page.items.map((organization) => ({
          kind: 'organization',
          id: organization.id,
          name: organization.legalName,
          phoneE164: null,
          phoneMasked: null,
          status: organization.status,
          createdAt: organization.createdAt,
          ifu: organization.ifu,
        })),
        nextCursor: page.nextCursor,
      };
    }

    const query = parsePersonQuery(input.query);
    if (!query) {
      throw accountAdminErrors.invalid(
        'query',
        'Saisissez au moins 2 lettres du nom, ou le numéro complet au format international (+229…).',
      );
    }
    const page = await this.customers.searchPeople({ query, limit, cursor });
    return {
      items: page.items.map((person) => ({
        kind: 'person',
        id: person.id,
        name: displayName(person.firstName, person.lastName),
        ...presentPhone(person.phoneE164, reader),
        status: person.status,
        createdAt: person.createdAt,
        ifu: null,
      })),
      nextCursor: page.nextCursor,
    };
  }
}

/** Identité d'une personne, présentée au lecteur. */
export interface CustomerOutput extends Omit<CustomerPersonView, 'emailVerifiedAt'> {
  phoneMasked: string | null;
  emailMasked: string | null;
  emailVerified: boolean;
  organizations: CustomerMembershipView[];
}

export class GetCustomerUseCase {
  constructor(
    private readonly customers: CustomerRepository,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async execute(userId: string): Promise<CustomerOutput> {
    const reader = requireCustomerReader();
    // Compte inconnu, supprimé ou du personnel : même réponse, rien n'en est dit.
    const person = isUuid(userId) ? await this.customers.findPerson(userId) : null;
    if (!person) throw accountAdminErrors.notFound();
    const organizations = await this.customers.memberships(person.id);
    if (reader.fullContact) {
      await this.customers.recordFileRead({
        id: this.ids.next(),
        actorId: reader.actorId,
        kind: 'person',
        subjectId: person.id,
        at: this.clock.now(),
      });
    }
    const { emailVerifiedAt, ...identity } = person;
    const email = person.email ? EmailAddress.parse(person.email) : null;
    return {
      ...identity,
      ...presentPhone(person.phoneE164, reader),
      email: reader.fullContact ? person.email : null,
      emailMasked: email?.masked() ?? null,
      emailVerified: person.email !== null && emailVerifiedAt !== null,
      organizations,
    };
  }
}

export interface CustomerOrganizationOutput {
  organization: Organization;
  members: (OrganizationMemberView & { phoneMasked: string | null })[];
}

export class GetCustomerOrganizationUseCase {
  constructor(
    private readonly customers: CustomerRepository,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async execute(organizationId: string): Promise<CustomerOrganizationOutput> {
    const reader = requireCustomerReader();
    const organization = isUuid(organizationId)
      ? await this.customers.findOrganization(organizationId)
      : null;
    if (!organization) throw organizationErrors.notFound();
    const members = await this.customers.members(organization.id);
    if (reader.fullContact) {
      await this.customers.recordFileRead({
        id: this.ids.next(),
        actorId: reader.actorId,
        kind: 'organization',
        subjectId: organization.id,
        at: this.clock.now(),
      });
    }
    return {
      organization,
      members: members.map((member) => ({ ...member, ...presentPhone(member.phoneE164, reader) })),
    };
  }
}
