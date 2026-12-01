import { type Metadata } from '@grpc/grpc-js';
import { identityV1 } from '@ksp/contracts';
import { AppError, type GrpcCaller } from '@ksp/platform';
import { Logger } from '@nestjs/common';
import { type Observable } from 'rxjs';
import { type Json } from '../../application/common/api.ports';
import {
  type CustomerIdentity,
  type CustomerOrganization,
  type CustomersApi,
  type CustomerSearch,
} from '../../application/customer/customers.ports';
import { USER_STATUS } from './identity-grpc.adapter';
import { toUpstreamError } from './upstream-error';

/** Réponse d'identity qui ne respecte pas le contrat : erreur interne, jamais transmise telle quelle. */
const malformed = (what: string) =>
  new AppError('INTERNAL', 'GATEWAY_UPSTREAM_ERROR', `Réponse d'identity inattendue (${what}).`);
const orNull = (value: string | undefined): string | null => (value ? value : null);

const ORGANIZATION_STATUS: Partial<Record<identityV1.OrganizationStatus, string>> = {
  [identityV1.OrganizationStatus.ORGANIZATION_STATUS_PENDING_REVIEW]: 'pending_review',
  [identityV1.OrganizationStatus.ORGANIZATION_STATUS_ACTIVE]: 'active',
  [identityV1.OrganizationStatus.ORGANIZATION_STATUS_REJECTED]: 'rejected',
  [identityV1.OrganizationStatus.ORGANIZATION_STATUS_SUSPENDED]: 'suspended',
};
const ORG_ROLE: Partial<Record<identityV1.OrgRole, string>> = {
  [identityV1.OrgRole.ORG_ROLE_ADMIN]: 'org_admin',
  [identityV1.OrgRole.ORG_ROLE_MEMBER]: 'org_member',
  [identityV1.OrgRole.ORG_ROLE_VIEWER]: 'org_viewer',
};
const KIND: Record<NonNullable<CustomerSearch['kind']>, identityV1.CustomerKind> = {
  person: identityV1.CustomerKind.CUSTOMER_KIND_PERSON,
  organization: identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION,
};

function userStatus(value: identityV1.UserStatus): string {
  const status = USER_STATUS[value];
  if (!status) throw malformed(`état ${value}`);
  return status;
}

function organizationStatus(value: identityV1.OrganizationStatus): string {
  const status = ORGANIZATION_STATUS[value];
  if (!status) throw malformed(`état ${value}`);
  return status;
}

function orgRole(value: identityV1.OrgRole): string {
  const role = ORG_ROLE[value];
  if (!role) throw malformed(`rôle ${value}`);
  return role;
}

/** Ligne de la recherche, au format du contrat OpenAPI (CustomerSummary). */
export function presentCustomerSummary(value: identityV1.CustomerSummary) {
  const organization = value.kind === identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION;
  if (!organization && value.kind !== identityV1.CustomerKind.CUSTOMER_KIND_PERSON) {
    throw malformed(`genre ${value.kind}`);
  }
  return {
    kind: organization ? 'organization' : 'person',
    id: value.id,
    name: orNull(value.name),
    phone: orNull(value.phoneE164),
    phoneMasked: orNull(value.phoneMasked),
    ifu: orNull(value.ifu),
    status: organization ? organizationStatus(value.organizationStatus) : userStatus(value.userStatus),
    createdAt: value.createdAt,
  };
}

/** Identité d'une personne (CustomerIdentity). */
export function presentCustomer(value: identityV1.Customer | undefined): CustomerIdentity {
  if (!value) throw malformed('client');
  return {
    userId: value.userId,
    firstName: orNull(value.firstName),
    lastName: orNull(value.lastName),
    phone: orNull(value.phoneE164),
    phoneMasked: orNull(value.phoneMasked),
    email: orNull(value.email),
    emailMasked: orNull(value.emailMasked),
    emailVerified: value.emailVerified,
    status: userStatus(value.status),
    createdAt: value.createdAt,
    suspendedAt: orNull(value.suspendedAt),
    suspensionReason: orNull(value.suspensionReason),
    deletionRequestedAt: orNull(value.deletionRequestedAt),
    deletionScheduledFor: orNull(value.deletionScheduledFor),
    organizations: value.organizations.map((membership) => ({
      organizationId: membership.organizationId,
      legalName: membership.legalName,
      status: organizationStatus(membership.status),
      role: orgRole(membership.role),
      joinedAt: membership.joinedAt,
    })),
  };
}

/** Organisation et membres (CustomerOrganization). */
export function presentCustomerOrganization(
  value: identityV1.GetCustomerOrganizationResponse,
): CustomerOrganization {
  const organization = value.organization;
  if (!organization) throw malformed('organisation');
  return {
    organizationId: organization.id,
    legalName: organization.legalName,
    address: organization.address,
    ifu: organization.ifu,
    rccm: orNull(organization.rccm),
    billingEmail: orNull(organization.billingEmail),
    status: organizationStatus(organization.status),
    createdAt: organization.createdAt,
    createdBy: organization.createdBy,
    reviewedAt: orNull(organization.reviewedAt),
    rejectionReason: orNull(organization.rejectionReason),
    suspendedAt: orNull(organization.suspendedAt),
    suspensionReason: orNull(organization.suspensionReason),
    members: value.members.map((member) => ({
      userId: member.userId,
      firstName: orNull(member.firstName),
      lastName: orNull(member.lastName),
      phone: orNull(member.phoneE164),
      phoneMasked: orNull(member.phoneMasked),
      role: orgRole(member.role),
      joinedAt: member.joinedAt,
    })),
  };
}

/**
 * Client gRPC de la fiche client d'identity (CustomerAdminService) : lectures rejouables (délai,
 * coupe-circuit, jeton de service par GrpcCaller). Aucun journal du contenu : noms et coordonnées.
 */
export class CustomersGrpcAdapter implements CustomersApi {
  private readonly logger = new Logger('IdentityCustomersGrpc');

  constructor(
    private readonly client: identityV1.CustomerAdminServiceClient,
    private readonly caller: GrpcCaller,
  ) {}

  async search(input: CustomerSearch): Promise<Json> {
    const res = await this.read('searchCustomers', (m) =>
      this.client.searchCustomers(
        {
          query: input.query,
          kind: input.kind ? KIND[input.kind] : identityV1.CustomerKind.CUSTOMER_KIND_UNSPECIFIED,
          limit: input.limit ?? 0,
          cursor: input.cursor ?? '',
        },
        m,
      ),
    );
    return { data: res.customers.map(presentCustomerSummary), nextCursor: res.nextCursor || null };
  }

  async getPerson(userId: string): Promise<CustomerIdentity> {
    const res = await this.read('getCustomer', (m) => this.client.getCustomer({ userId }, m));
    return presentCustomer(res.customer);
  }

  async getOrganization(organizationId: string): Promise<CustomerOrganization> {
    const res = await this.read('getCustomerOrganization', (m) =>
      this.client.getCustomerOrganization({ organizationId }, m),
    );
    return presentCustomerOrganization(res);
  }

  private async read<T>(name: string, invoke: (metadata: Metadata) => Observable<T>): Promise<T> {
    try {
      return await this.caller.call(name, invoke, { idempotent: true });
    } catch (error) {
      const upstream = toUpstreamError('identity', error);
      if (upstream.code !== (error as AppError)?.code) {
        this.logger.warn(`identity.${name} : ${(error as AppError)?.code ?? 'erreur'} → ${upstream.code}`);
      }
      throw upstream;
    }
  }
}
