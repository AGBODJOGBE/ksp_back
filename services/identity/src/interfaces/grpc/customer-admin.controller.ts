import { AllowedCallers } from '@ksp/platform';
import { identityV1 } from '@ksp/contracts';
import { Controller } from '@nestjs/common';
import { accountAdminErrors } from '../../application/account-admin/account-admin-errors';
import {
  type CustomerOrganizationOutput,
  type CustomerOutput,
  type CustomerSummaryOutput,
  GetCustomerOrganizationUseCase,
  GetCustomerUseCase,
  SearchCustomersUseCase,
} from '../../application/customer/customer.use-cases';
import { type CustomerKind } from '../../domain/customer/customer';
import { type OrganizationStatus } from '../../domain/organization/organization';
import { ORG_ROLE, ORGANIZATION_STATUS, toOrganizationMessage, USER_STATUS } from './mappers';

const iso = (value: Date | null): string => value?.toISOString() ?? '';

/** Genre demandé ; non précisé : personnes. Une valeur inconnue est refusée. */
function customerKind(kind: identityV1.CustomerKind): CustomerKind {
  switch (kind) {
    case identityV1.CustomerKind.CUSTOMER_KIND_UNSPECIFIED:
    case identityV1.CustomerKind.CUSTOMER_KIND_PERSON:
      return 'person';
    case identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION:
      return 'organization';
    default:
      throw accountAdminErrors.invalid('query', 'Recherchez une personne ou une organisation.');
  }
}

/** Ligne de la recherche → message CustomerSummary (chaîne vide pour une valeur absente). */
export function toCustomerSummaryMessage(summary: CustomerSummaryOutput): identityV1.CustomerSummary {
  const person = summary.kind === 'person';
  return {
    kind: person
      ? identityV1.CustomerKind.CUSTOMER_KIND_PERSON
      : identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION,
    id: summary.id,
    name: summary.name ?? '',
    phoneE164: summary.phoneE164 ?? '',
    phoneMasked: summary.phoneMasked ?? '',
    userStatus: person
      ? USER_STATUS[summary.status as keyof typeof USER_STATUS]
      : identityV1.UserStatus.USER_STATUS_UNSPECIFIED,
    organizationStatus: person
      ? identityV1.OrganizationStatus.ORGANIZATION_STATUS_UNSPECIFIED
      : ORGANIZATION_STATUS[summary.status as OrganizationStatus],
    createdAt: summary.createdAt.toISOString(),
    ifu: summary.ifu ?? '',
  };
}

/** Identité d'une personne → message Customer. */
export function toCustomerMessage(customer: CustomerOutput): identityV1.Customer {
  return {
    userId: customer.id,
    status: USER_STATUS[customer.status],
    firstName: customer.firstName ?? '',
    lastName: customer.lastName ?? '',
    phoneE164: customer.phoneE164 ?? '',
    phoneMasked: customer.phoneMasked ?? '',
    email: customer.email ?? '',
    emailMasked: customer.emailMasked ?? '',
    emailVerified: customer.emailVerified,
    createdAt: customer.createdAt.toISOString(),
    suspendedAt: iso(customer.suspendedAt),
    suspensionReason: customer.suspensionReason ?? '',
    deletionRequestedAt: iso(customer.deletionRequestedAt),
    deletionScheduledFor: iso(customer.deletionScheduledFor),
    organizations: customer.organizations.map((membership) => ({
      organizationId: membership.organizationId,
      legalName: membership.legalName,
      status: ORGANIZATION_STATUS[membership.status],
      role: ORG_ROLE[membership.role],
      joinedAt: membership.joinedAt.toISOString(),
    })),
  };
}

/** Organisation et membres → message GetCustomerOrganizationResponse. */
export function toCustomerOrganizationMessage(
  file: CustomerOrganizationOutput,
): identityV1.GetCustomerOrganizationResponse {
  return {
    organization: toOrganizationMessage(file.organization),
    members: file.members.map((member) => ({
      userId: member.userId,
      role: ORG_ROLE[member.role],
      firstName: member.firstName ?? '',
      lastName: member.lastName ?? '',
      phoneE164: member.phoneE164 ?? '',
      phoneMasked: member.phoneMasked ?? '',
      joinedAt: member.joinedAt.toISOString(),
    })),
  };
}

/**
 * Adaptateur gRPC de la fiche client du back-office, réservé à la gateway. Permission, double
 * authentification et masquage des coordonnées revérifiés par les cas d'usage.
 */
@Controller()
@AllowedCallers('gateway')
@identityV1.CustomerAdminServiceControllerMethods()
export class CustomerAdminGrpcController implements identityV1.CustomerAdminServiceController {
  constructor(
    private readonly searchCustomersUseCase: SearchCustomersUseCase,
    private readonly getCustomerUseCase: GetCustomerUseCase,
    private readonly getCustomerOrganizationUseCase: GetCustomerOrganizationUseCase,
  ) {}

  async searchCustomers(
    request: identityV1.SearchCustomersRequest,
  ): Promise<identityV1.SearchCustomersResponse> {
    const page = await this.searchCustomersUseCase.execute({
      query: request.query,
      kind: customerKind(request.kind),
      limit: request.limit,
      cursor: request.cursor,
    });
    return { customers: page.items.map(toCustomerSummaryMessage), nextCursor: page.nextCursor ?? '' };
  }

  async getCustomer(request: identityV1.GetCustomerRequest): Promise<identityV1.GetCustomerResponse> {
    return { customer: toCustomerMessage(await this.getCustomerUseCase.execute(request.userId)) };
  }

  async getCustomerOrganization(
    request: identityV1.GetCustomerOrganizationRequest,
  ): Promise<identityV1.GetCustomerOrganizationResponse> {
    return toCustomerOrganizationMessage(
      await this.getCustomerOrganizationUseCase.execute(request.organizationId),
    );
  }
}
