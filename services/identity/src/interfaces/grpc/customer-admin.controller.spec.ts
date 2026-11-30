import { identityV1 } from '@ksp/contracts';
import { AppError, type RequestContext, runWithContext } from '@ksp/platform';
import {
  GetCustomerOrganizationUseCase,
  GetCustomerUseCase,
  SearchCustomersUseCase,
} from '../../application/customer/customer.use-cases';
import { InMemoryCustomers } from '../../application/testing/customer-fakes';
import { CustomerAdminGrpcController } from './customer-admin.controller';

const FINANCE = '0192f1c4-0000-7000-8000-00000000f001';
const AWA = '0192f1c4-0000-7000-8000-00000000c001';
const BENIN_PROPRE = '0192f1c4-0000-7000-8000-0000000000a1';

const as = <T>(permissions: string[], fn: () => Promise<T>): Promise<T> => {
  const context: RequestContext = {
    correlationId: 'c',
    user: {
      userId: FINANCE,
      sessionId: 's',
      activeContext: 'personal',
      roles: [{ role: 'finance_officer', scopeType: 'domain', scopeId: 'wallet' }],
      mfa: true,
      authTime: Math.floor(Date.now() / 1000),
      permissions,
    },
  };
  return runWithContext(context, fn);
};
const FULL = ['identity.customer.read', 'identity.customer.read_contact'];
const MASKED = ['identity.customer.read'];

function controller() {
  let seq = 0;
  const ids = { next: () => `0192f1c4-0000-7000-8000-${String(++seq).padStart(12, '0')}` };
  const clock = { now: () => new Date('2026-11-27T10:00:00Z') };
  const customers = new InMemoryCustomers();
  customers.addPerson({
    id: AWA,
    firstName: 'Awa',
    lastName: 'Dossou',
    phoneE164: '+2290197000045',
    email: 'awa.dossou@exemple.bj',
    emailVerifiedAt: new Date('2026-10-20T08:00:00Z'),
    createdAt: new Date('2026-10-19T12:00:00Z'),
  });
  customers.addOrganization({
    id: BENIN_PROPRE,
    legalName: 'SARL Bénin Propre',
    ifu: '3201912345678',
    createdBy: AWA,
  });
  customers.membersOf.set(BENIN_PROPRE, [
    {
      userId: AWA,
      role: 'org_admin',
      firstName: 'Awa',
      lastName: 'Dossou',
      phoneE164: '+2290197000045',
      joinedAt: new Date('2026-10-27T10:00:00Z'),
    },
  ]);
  return new CustomerAdminGrpcController(
    new SearchCustomersUseCase(customers),
    new GetCustomerUseCase(customers, ids, clock),
    new GetCustomerOrganizationUseCase(customers, ids, clock),
  );
}

describe('CustomerAdminGrpcController', () => {
  it('SearchCustomers : personnes par défaut, message complet', async () => {
    const response = await as(FULL, () =>
      controller().searchCustomers({
        query: 'Dossou',
        kind: identityV1.CustomerKind.CUSTOMER_KIND_UNSPECIFIED,
        limit: 0,
        cursor: '',
      }),
    );
    expect(response).toEqual({
      customers: [
        {
          kind: identityV1.CustomerKind.CUSTOMER_KIND_PERSON,
          id: AWA,
          name: 'Awa Dossou',
          phoneE164: '+2290197000045',
          phoneMasked: '+229********45',
          userStatus: identityV1.UserStatus.USER_STATUS_ACTIVE,
          organizationStatus: identityV1.OrganizationStatus.ORGANIZATION_STATUS_UNSPECIFIED,
          createdAt: '2026-10-19T12:00:00.000Z',
          ifu: '',
        },
      ],
      nextCursor: '',
    });
  });

  it('SearchCustomers : organisations, état de l’organisation', async () => {
    const response = await as(MASKED, () =>
      controller().searchCustomers({
        query: 'bénin',
        kind: identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION,
        limit: 10,
        cursor: '',
      }),
    );
    expect(response.customers).toEqual([
      {
        kind: identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION,
        id: BENIN_PROPRE,
        name: 'SARL Bénin Propre',
        phoneE164: '',
        phoneMasked: '',
        userStatus: identityV1.UserStatus.USER_STATUS_UNSPECIFIED,
        organizationStatus: identityV1.OrganizationStatus.ORGANIZATION_STATUS_ACTIVE,
        createdAt: '2026-10-27T10:00:00.000Z',
        ifu: '3201912345678',
      },
    ]);
  });

  it('SearchCustomers : genre inconnu refusé', async () => {
    const error = await as(FULL, () =>
      controller().searchCustomers({
        query: 'Dossou',
        kind: identityV1.CustomerKind.UNRECOGNIZED,
        limit: 0,
        cursor: '',
      }),
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('IDENTITY_ACCOUNT_ADMIN_INVALID');
  });

  it('GetCustomer : chaîne vide pour une valeur absente, coordonnées selon la permission', async () => {
    const full = await as(FULL, () => controller().getCustomer({ userId: AWA }));
    expect(full.customer).toEqual({
      userId: AWA,
      status: identityV1.UserStatus.USER_STATUS_ACTIVE,
      firstName: 'Awa',
      lastName: 'Dossou',
      phoneE164: '+2290197000045',
      phoneMasked: '+229********45',
      email: 'awa.dossou@exemple.bj',
      emailMasked: 'a***@exemple.bj',
      emailVerified: true,
      createdAt: '2026-10-19T12:00:00.000Z',
      suspendedAt: '',
      suspensionReason: '',
      deletionRequestedAt: '',
      deletionScheduledFor: '',
      organizations: [
        {
          organizationId: BENIN_PROPRE,
          legalName: 'SARL Bénin Propre',
          status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_ACTIVE,
          role: identityV1.OrgRole.ORG_ROLE_ADMIN,
          joinedAt: '2026-10-27T10:00:00.000Z',
        },
      ],
    });
    const masked = await as(MASKED, () => controller().getCustomer({ userId: AWA }));
    expect(masked.customer).toMatchObject({
      phoneE164: '',
      phoneMasked: '+229********45',
      email: '',
      emailMasked: 'a***@exemple.bj',
    });
  });

  it('GetCustomerOrganization : organisation et membres', async () => {
    const response = await as(MASKED, () =>
      controller().getCustomerOrganization({ organizationId: BENIN_PROPRE }),
    );
    expect(response.organization).toMatchObject({
      id: BENIN_PROPRE,
      legalName: 'SARL Bénin Propre',
      ifu: '3201912345678',
      status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_ACTIVE,
      createdBy: AWA,
    });
    expect(response.members).toEqual([
      {
        userId: AWA,
        role: identityV1.OrgRole.ORG_ROLE_ADMIN,
        firstName: 'Awa',
        lastName: 'Dossou',
        phoneE164: '',
        phoneMasked: '+229********45',
        joinedAt: '2026-10-27T10:00:00.000Z',
      },
    ]);
  });
});
