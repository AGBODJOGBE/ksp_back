import { type AddressInfo, createServer } from 'node:net';
import { identityV1 } from '@ksp/contracts';
import {
  AppError,
  currentContext,
  GrpcContextInterceptor,
  GrpcExceptionFilter,
  grpcServerOptions,
  loadConfig,
  type RequestContext,
  SERVICE_TOKEN_PROVIDER,
  ServiceTokenVerifier,
  type ServiceTokenProvider,
} from '@ksp/platform';
import { Controller, Inject, type INestMicroservice, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions } from '@nestjs/microservices';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type KeyLike,
  SignJWT,
} from 'jose';
import { AppModule } from '../../src/app.module';
import { type PublicSigningKey } from '../../src/application/keys/public-keys';
import { configSchema } from '../../src/config';
import { type JwksSource } from '../../src/infrastructure/keys/signing-keys-cache';
import { configureHttpApp } from '../../src/interfaces/http/http-app';
import { JWKS_SOURCE } from '../../src/tokens';

/**
 * Harnais de bout en bout : la vraie gateway (module, chaîne HTTP, client gRPC) face à un serveur
 * gRPC identity simulé, qui implémente le contrôleur généré depuis identity.proto et vérifie le
 * jeton de service de la gateway avec le kit, comme le vrai service.
 */

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export const USER_ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e11';
export const SESSION_ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e10';

export const protoUser: identityV1.User = {
  id: USER_ID,
  status: identityV1.UserStatus.USER_STATUS_ACTIVE,
  firstName: '',
  lastName: '',
  phoneE164: '+2290197000045',
  email: '',
  preferredLanguage: 'fr',
  createdAt: '2026-10-17T10:00:00.000Z',
  emailVerified: false,
};

/** Contexte personnel (particulier) : celui de toute session à son ouverture. */
export const protoIndividual: identityV1.ActiveContext = {
  type: identityV1.ContextType.CONTEXT_TYPE_INDIVIDUAL,
  organizationId: '',
  organizationName: '',
};

export const ORGANIZATION_ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0a01';

/** Organisation validée, telle qu'identity la renvoie. */
export const protoOrganization: identityV1.Organization = {
  id: ORGANIZATION_ID,
  legalName: 'SARL Bénin Propre',
  address: 'Lot 1234, Haie Vive, Cotonou',
  ifu: '3201912345678',
  rccm: '',
  billingEmail: 'compta@beninpropre.bj',
  status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_ACTIVE,
  createdBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e11',
  createdAt: '2026-10-27T10:00:00.000Z',
  reviewedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8dad01',
  reviewedAt: '2026-10-27T11:00:00.000Z',
  rejectionReason: '',
  suspendedAt: '',
  suspensionReason: '',
};

export const ACCOUNT_ID = '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0002';

/** Fiche d'un compte, telle qu'identity la renvoie (administration des comptes, ADR-043). */
export const protoAccountDetail: identityV1.AccountDetail = {
  account: {
    userId: ACCOUNT_ID,
    status: identityV1.UserStatus.USER_STATUS_ACTIVE,
    firstName: 'Awa',
    lastName: 'Dossou',
    phoneE164: '+2290197000045',
    phoneMasked: '+229********45',
    createdAt: '2026-10-19T12:00:00.000Z',
    suspendedAt: '',
    suspensionReason: '',
    roleCodes: ['cleaning_agent'],
  },
  mfa: { configured: true, configuredAt: '2026-10-20T08:00:00.000Z', recoveryCodesRemaining: 9 },
  roles: [
    {
      id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0b01',
      roleCode: 'cleaning_agent',
      roleDescription: 'Agent de terrain du nettoyage',
      service: 'cleaning',
      scopeType: identityV1.ScopeType.SCOPE_TYPE_DOMAIN,
      scopeId: 'cleaning',
      grantedAt: '2026-10-20T07:00:00.000Z',
      grantedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8dad01',
      grantedByName: 'Afi Kpodar',
      grantReason: 'Recrutée comme agent de terrain.',
      revokedAt: '',
      revokedBy: '',
      revokedByName: '',
      revokeReason: '',
      revocable: true,
    },
    {
      id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0b00',
      roleCode: 'super_admin',
      roleDescription: 'Direction KSP',
      service: 'identity',
      scopeType: identityV1.ScopeType.SCOPE_TYPE_GLOBAL,
      scopeId: '',
      grantedAt: '2026-10-01T07:00:00.000Z',
      grantedBy: '',
      grantedByName: '',
      grantReason: '',
      revokedAt: '2026-10-02T07:00:00.000Z',
      revokedBy: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8dad01',
      revokedByName: '',
      revokeReason: 'Erreur d’attribution.',
      revocable: false,
    },
  ],
  history: [
    {
      id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0c01',
      action: 'user.role_granted',
      at: '2026-10-20T07:00:00.000Z',
      actorId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8dad01',
      actorName: 'Afi Kpodar',
      roleCode: 'cleaning_agent',
      reason: 'Recrutée comme agent de terrain.',
    },
  ],
  actions: { grantRole: true, suspend: true, reactivate: false, resetMfa: true },
};

const protoMembership: identityV1.OrganizationMembership = {
  organization: protoOrganization,
  role: identityV1.OrgRole.ORG_ROLE_ADMIN,
  pendingBillingEmail: '',
};

/** Rôle géré au back-office (R-RB-02), tel que le rend identity. */
export const protoManagedRole: identityV1.ManagedRole = {
  code: 'cleaning_planner',
  name: 'Planificateur Nettoyage',
  description: 'Planifie les visites et les séances.',
  service: 'identity',
  origin: 'custom',
  scopeType: identityV1.ScopeType.SCOPE_TYPE_GLOBAL,
  permissions: ['cleaning.planning.manage', 'cleaning.request.read'],
  sensitive: false,
  backofficeAccess: true,
  requiresMfa: true,
  active: true,
  editable: true,
  activeAssignments: 0,
  createdAt: '2026-11-20T09:00:00.000Z',
  createdBy: ACCOUNT_ID,
  updatedAt: '',
  updatedBy: '',
  deactivatedAt: '',
  deactivatedBy: '',
};

export function protoSession(refreshToken = 'rt-new'): identityV1.SessionTokens {
  return {
    accessToken: 'eyJhbGciOiJFUzI1NiJ9.e30.c2ln',
    accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    refreshToken,
    refreshTokenExpiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    sessionId: SESSION_ID,
    user: protoUser,
    profileIncomplete: true,
    activeContext: protoIndividual,
  };
}

type AuthMethod = keyof identityV1.AuthServiceController;
type AccountMethod = keyof identityV1.AccountServiceController;
type OrganizationMethod = keyof identityV1.OrganizationServiceController;
type OrganizationAdminMethod = keyof identityV1.OrganizationAdminServiceController;
type AccountAdminMethod = keyof identityV1.AccountAdminServiceController;
// Fiche client
type CustomerAdminMethod = keyof identityV1.CustomerAdminServiceController;
export type StubMethod =
  | AuthMethod
  | AccountMethod
  | OrganizationMethod
  | OrganizationAdminMethod
  | AccountAdminMethod
  | CustomerAdminMethod;

/** Client de la fiche client, tel qu’identity le rend avec les coordonnées complètes. */
export const protoCustomer: identityV1.Customer = {
  userId: ACCOUNT_ID,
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
      organizationId: ORGANIZATION_ID,
      legalName: 'SARL Bénin Propre',
      status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_ACTIVE,
      role: identityV1.OrgRole.ORG_ROLE_ADMIN,
      joinedAt: '2026-10-27T10:00:00.000Z',
    },
  ],
};

/** Comme identity : coordonnées complètes seulement avec identity.customer.read_contact. */
function seesFullContact(): boolean {
  return currentContext()?.user?.permissions?.includes('identity.customer.read_contact') ?? false;
}

export interface RecordedCall {
  method: StubMethod;
  request: Record<string, unknown>;
  context: RequestContext | undefined;
}

/** Comportement du service simulé : réponses par défaut, remplaçables méthode par méthode. */
export class IdentityStub {
  readonly calls: RecordedCall[] = [];
  private readonly overrides = new Map<StubMethod, (request: Record<string, unknown>) => Promise<unknown>>();

  readonly defaults: Record<StubMethod, (request: Record<string, unknown>) => unknown> = {
    requestOtp: () => ({
      challengeId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f',
      maskedTarget: '+229********45',
      channel: identityV1.OtpChannel.OTP_CHANNEL_WHATSAPP,
      expiresInSeconds: 300,
      resendAfterSeconds: 60,
    }),
    verifyOtp: () => ({ result: { session: protoSession() }, isNewUser: true }),
    refreshSession: () => ({ session: protoSession('rt-rotated') }),
    logout: (request) => ({
      revokedSessions: request['scope'] === identityV1.LogoutScope.LOGOUT_SCOPE_ALL_DEVICES ? 3 : 1,
    }),
    getSigningKeys: () => ({ keys: [] }),
    enrollTotp: () => ({
      secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
      otpauthUri:
        'otpauth://totp/KSP:%2B2290197000045?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=KSP&algorithm=SHA1&digits=6&period=30',
      issuer: 'KSP',
      accountName: '+2290197000045',
      digits: 6,
      periodSeconds: 30,
    }),
    confirmTotp: () => ({
      session: protoSession('rt-admin'),
      recoveryCodes: Array.from({ length: 10 }, (_, index) => `7KQ2M-X9PD${index}`),
    }),
    verifyMfa: () => ({ session: protoSession('rt-admin'), recoveryCodesRemaining: 9 }),
    getMe: () => ({
      user: protoUser,
      profileIncomplete: true,
      pendingEmail: '',
      activeContext: protoIndividual,
    }),
    updateMe: (request) => ({
      user: { ...protoUser, ...request },
      profileIncomplete: !request['firstName'],
      pendingEmail: '',
      activeContext: protoIndividual,
    }),
    changeEmail: (request) => ({
      pendingEmail: String(request['email']).trim().toLowerCase(),
      expiresInSeconds: 900,
      resendAfterSeconds: 60,
    }),
    confirmEmail: () => ({
      user: { ...protoUser, email: 'koffi@exemple.com', emailVerified: true },
      profileIncomplete: true,
      activeContext: protoIndividual,
    }),
    requestDeletion: () => ({
      deletion: {
        requestedAt: '2026-11-05T10:00:00.000Z',
        scheduledFor: '2026-12-05T10:00:00.000Z',
        postponedBy: [],
      },
    }),
    cancelDeletion: () => ({
      user: protoUser,
      profileIncomplete: false,
      activeContext: protoIndividual,
      accessToken: 'eyJhbGciOiJFUzI1NiJ9.e30.Y2FuY2Vs',
      accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    }),
    switchContext: (request) => ({
      accessToken: 'eyJhbGciOiJFUzI1NiJ9.e30.b3Jn',
      accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      activeContext: request['organizationId']
        ? {
            type: identityV1.ContextType.CONTEXT_TYPE_BUSINESS,
            organizationId: String(request['organizationId']),
            organizationName: 'SARL Bénin Propre',
          }
        : protoIndividual,
    }),
    createOrganization: () => ({
      membership: {
        ...protoMembership,
        organization: {
          ...protoOrganization,
          billingEmail: '',
          status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_PENDING_REVIEW,
          reviewedBy: '',
          reviewedAt: '',
        },
      },
    }),
    listMyOrganizations: () => ({ memberships: [protoMembership] }),
    getMyOrganization: () => ({ membership: protoMembership }),
    changeOrganizationBillingEmail: (request) => ({
      pendingEmail: String(request['email']).trim().toLowerCase(),
      expiresInSeconds: 900,
      resendAfterSeconds: 60,
    }),
    confirmOrganizationBillingEmail: () => ({ membership: protoMembership }),
    listOrganizations: () => ({ organizations: [protoOrganization], nextCursor: ORGANIZATION_ID }),
    findAccountByPhone: () => ({
      account: {
        userId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d0002',
        status: identityV1.UserStatus.USER_STATUS_ACTIVE,
        firstName: 'Awa',
        lastName: '',
        phoneMasked: '+229********45',
      },
    }),
    searchAccounts: () => ({ accounts: [protoAccountDetail.account!], nextCursor: '' }),
    getAccount: () => ({ detail: protoAccountDetail }),
    listAssignableRoles: () => ({
      roles: [
        {
          code: 'cleaning_agent',
          service: 'cleaning',
          scopeType: identityV1.ScopeType.SCOPE_TYPE_DOMAIN,
          description: 'Agent de terrain du nettoyage',
          backofficeAccess: true,
          grantable: true,
        },
      ],
    }),
    grantAccountRole: () => ({ detail: protoAccountDetail }),
    revokeAccountRole: () => ({ detail: protoAccountDetail }),
    suspendAccount: (request) => ({
      detail: {
        ...protoAccountDetail,
        account: {
          ...protoAccountDetail.account!,
          status: identityV1.UserStatus.USER_STATUS_SUSPENDED,
          suspendedAt: '2026-11-07T10:00:00.000Z',
          suspensionReason: String(request['reason']),
        },
      },
    }),
    reactivateAccount: () => ({ detail: protoAccountDetail }),
    resetAccountMfa: () => ({
      detail: {
        ...protoAccountDetail,
        mfa: { configured: false, configuredAt: '', recoveryCodesRemaining: 0 },
      },
    }),
    getOrganization: () => ({
      organization: protoOrganization,
      members: [
        {
          userId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e11',
          role: identityV1.OrgRole.ORG_ROLE_ADMIN,
          firstName: 'Koffi',
          lastName: '',
          phoneE164: '+2290197000045',
          joinedAt: '2026-10-27T10:00:00.000Z',
        },
      ],
    }),
    validateOrganization: () => ({ organization: protoOrganization }),
    rejectOrganization: (request) => ({
      organization: {
        ...protoOrganization,
        status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_REJECTED,
        billingEmail: '',
        rejectionReason: String(request['reason']),
      },
    }),
    suspendOrganization: (request) => ({
      organization: {
        ...protoOrganization,
        status: identityV1.OrganizationStatus.ORGANIZATION_STATUS_SUSPENDED,
        suspendedAt: '2026-10-28T09:00:00.000Z',
        suspensionReason: String(request['reason']),
      },
    }),
    reactivateOrganization: () => ({ organization: protoOrganization }),
    // Méthodes du contrat v2 pas encore routées par la gateway : réponse vide.
    listOrganizationMembers: () => ({}),
    inviteOrganizationMember: () => ({}),
    listMyOrganizationInvitations: () => ({}),
    respondToOrganizationInvitation: () => ({}),
    changeOrganizationMemberRole: () => ({}),
    removeOrganizationMember: () => ({}),
    listPermissions: () => ({
      permissions: [
        {
          code: 'cleaning.planning.manage',
          description: 'Affecter les agents',
          service: 'cleaning',
          module: 'planning',
          retired: false,
        },
      ],
    }),
    getRole: () => ({ role: protoManagedRole }),
    createRole: () => ({ role: protoManagedRole }),
    updateRole: () => ({ role: protoManagedRole }),
    deactivateRole: () => ({
      role: {
        ...protoManagedRole,
        active: false,
        deactivatedAt: '2026-11-20T10:00:00.000Z',
        deactivatedBy: ACCOUNT_ID,
      },
    }),
    // Fiche client
    searchCustomers: (request) =>
      request['kind'] === identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION
        ? {
            customers: [
              {
                kind: identityV1.CustomerKind.CUSTOMER_KIND_ORGANIZATION,
                id: ORGANIZATION_ID,
                name: protoOrganization.legalName,
                phoneE164: '',
                phoneMasked: '',
                userStatus: identityV1.UserStatus.USER_STATUS_UNSPECIFIED,
                organizationStatus: protoOrganization.status,
                createdAt: protoOrganization.createdAt,
                ifu: protoOrganization.ifu,
              },
            ],
            nextCursor: '',
          }
        : {
            customers: [
              {
                kind: identityV1.CustomerKind.CUSTOMER_KIND_PERSON,
                id: ACCOUNT_ID,
                name: 'Awa Dossou',
                phoneE164: seesFullContact() ? protoCustomer.phoneE164 : '',
                phoneMasked: protoCustomer.phoneMasked,
                userStatus: protoCustomer.status,
                organizationStatus: identityV1.OrganizationStatus.ORGANIZATION_STATUS_UNSPECIFIED,
                createdAt: protoCustomer.createdAt,
                ifu: '',
              },
            ],
            nextCursor: ACCOUNT_ID,
          },
    getCustomer: (request) => ({
      customer: {
        ...protoCustomer,
        userId: String(request['userId']),
        ...(seesFullContact() ? {} : { phoneE164: '', email: '' }),
      },
    }),
    getCustomerOrganization: (request) => ({
      organization: { ...protoOrganization, id: String(request['organizationId']) },
      members: [
        {
          userId: ACCOUNT_ID,
          role: identityV1.OrgRole.ORG_ROLE_ADMIN,
          firstName: 'Awa',
          lastName: 'Dossou',
          phoneE164: seesFullContact() ? protoCustomer.phoneE164 : '',
          phoneMasked: protoCustomer.phoneMasked,
          joinedAt: '2026-10-27T10:00:00.000Z',
        },
      ],
    }),
  };

  /** Remplace la réponse d'une méthode (erreur métier, délai…) jusqu'à reset(). */
  on(method: StubMethod, handler: (request: Record<string, unknown>) => Promise<unknown>): void {
    this.overrides.set(method, handler);
  }

  reset(): void {
    this.overrides.clear();
    this.calls.length = 0;
  }

  last(method: StubMethod): RecordedCall | undefined {
    return this.calls.filter((call) => call.method === method).at(-1);
  }

  async handle(method: StubMethod, request: Record<string, unknown>): Promise<never> {
    this.calls.push({ method, request, context: currentContext() });
    const override = this.overrides.get(method);
    return (override ? await override(request) : this.defaults[method](request)) as never;
  }
}

const STUB = Symbol('IDENTITY_STUB');

@Controller()
@identityV1.AuthServiceControllerMethods()
class StubAuthController implements identityV1.AuthServiceController {
  constructor(@Inject(STUB) private readonly stub: IdentityStub) {}
  requestOtp(request: identityV1.RequestOtpRequest) {
    return this.stub.handle('requestOtp', { ...request });
  }
  verifyOtp(request: identityV1.VerifyOtpRequest) {
    return this.stub.handle('verifyOtp', { ...request });
  }
  refreshSession(request: identityV1.RefreshSessionRequest) {
    return this.stub.handle('refreshSession', { ...request });
  }
  logout(request: identityV1.LogoutRequest) {
    return this.stub.handle('logout', { ...request });
  }
  getSigningKeys(request: identityV1.GetSigningKeysRequest) {
    return this.stub.handle('getSigningKeys', { ...request });
  }
  enrollTotp(request: identityV1.EnrollTotpRequest) {
    return this.stub.handle('enrollTotp', { ...request });
  }
  confirmTotp(request: identityV1.ConfirmTotpRequest) {
    return this.stub.handle('confirmTotp', { ...request });
  }
  verifyMfa(request: identityV1.VerifyMfaRequest) {
    return this.stub.handle('verifyMfa', { ...request });
  }
  switchContext(request: identityV1.SwitchContextRequest) {
    return this.stub.handle('switchContext', { ...request });
  }
}

@Controller()
@identityV1.OrganizationServiceControllerMethods()
class StubOrganizationController implements identityV1.OrganizationServiceController {
  constructor(@Inject(STUB) private readonly stub: IdentityStub) {}
  createOrganization(request: identityV1.CreateOrganizationRequest) {
    return this.stub.handle('createOrganization', { ...request });
  }
  listMyOrganizations(request: identityV1.ListMyOrganizationsRequest) {
    return this.stub.handle('listMyOrganizations', { ...request });
  }
  getMyOrganization(request: identityV1.GetMyOrganizationRequest) {
    return this.stub.handle('getMyOrganization', { ...request });
  }
  changeOrganizationBillingEmail(request: identityV1.ChangeOrganizationBillingEmailRequest) {
    return this.stub.handle('changeOrganizationBillingEmail', { ...request });
  }
  confirmOrganizationBillingEmail(request: identityV1.ConfirmOrganizationBillingEmailRequest) {
    return this.stub.handle('confirmOrganizationBillingEmail', { ...request });
  }
  listOrganizationMembers(request: identityV1.ListOrganizationMembersRequest) {
    return this.stub.handle('listOrganizationMembers', { ...request });
  }
  inviteOrganizationMember(request: identityV1.InviteOrganizationMemberRequest) {
    return this.stub.handle('inviteOrganizationMember', { ...request });
  }
  listMyOrganizationInvitations(request: identityV1.ListMyOrganizationInvitationsRequest) {
    return this.stub.handle('listMyOrganizationInvitations', { ...request });
  }
  respondToOrganizationInvitation(request: identityV1.RespondToOrganizationInvitationRequest) {
    return this.stub.handle('respondToOrganizationInvitation', { ...request });
  }
  changeOrganizationMemberRole(request: identityV1.ChangeOrganizationMemberRoleRequest) {
    return this.stub.handle('changeOrganizationMemberRole', { ...request });
  }
  removeOrganizationMember(request: identityV1.RemoveOrganizationMemberRequest) {
    return this.stub.handle('removeOrganizationMember', { ...request });
  }
}

@Controller()
@identityV1.OrganizationAdminServiceControllerMethods()
class StubOrganizationAdminController implements identityV1.OrganizationAdminServiceController {
  constructor(@Inject(STUB) private readonly stub: IdentityStub) {}
  listOrganizations(request: identityV1.ListOrganizationsRequest) {
    return this.stub.handle('listOrganizations', { ...request });
  }
  getOrganization(request: identityV1.GetOrganizationRequest) {
    return this.stub.handle('getOrganization', { ...request });
  }
  validateOrganization(request: identityV1.ValidateOrganizationRequest) {
    return this.stub.handle('validateOrganization', { ...request });
  }
  rejectOrganization(request: identityV1.RejectOrganizationRequest) {
    return this.stub.handle('rejectOrganization', { ...request });
  }
  suspendOrganization(request: identityV1.SuspendOrganizationRequest) {
    return this.stub.handle('suspendOrganization', { ...request });
  }
  reactivateOrganization(request: identityV1.ReactivateOrganizationRequest) {
    return this.stub.handle('reactivateOrganization', { ...request });
  }
}

@Controller()
@identityV1.AccountAdminServiceControllerMethods()
class StubAccountAdminController implements identityV1.AccountAdminServiceController {
  constructor(@Inject(STUB) private readonly stub: IdentityStub) {}
  findAccountByPhone(request: identityV1.FindAccountByPhoneRequest) {
    return this.stub.handle('findAccountByPhone', { ...request });
  }
  searchAccounts(request: identityV1.SearchAccountsRequest) {
    return this.stub.handle('searchAccounts', { ...request });
  }
  getAccount(request: identityV1.GetAccountRequest) {
    return this.stub.handle('getAccount', { ...request });
  }
  listAssignableRoles(request: identityV1.ListAssignableRolesRequest) {
    return this.stub.handle('listAssignableRoles', { ...request });
  }
  grantAccountRole(request: identityV1.GrantAccountRoleRequest) {
    return this.stub.handle('grantAccountRole', { ...request });
  }
  revokeAccountRole(request: identityV1.RevokeAccountRoleRequest) {
    return this.stub.handle('revokeAccountRole', { ...request });
  }
  suspendAccount(request: identityV1.SuspendAccountRequest) {
    return this.stub.handle('suspendAccount', { ...request });
  }
  reactivateAccount(request: identityV1.ReactivateAccountRequest) {
    return this.stub.handle('reactivateAccount', { ...request });
  }
  resetAccountMfa(request: identityV1.ResetAccountMfaRequest) {
    return this.stub.handle('resetAccountMfa', { ...request });
  }
  listPermissions(request: identityV1.ListPermissionsRequest) {
    return this.stub.handle('listPermissions', { ...request });
  }
  getRole(request: identityV1.GetRoleRequest) {
    return this.stub.handle('getRole', { ...request });
  }
  createRole(request: identityV1.CreateRoleRequest) {
    return this.stub.handle('createRole', { ...request });
  }
  updateRole(request: identityV1.UpdateRoleRequest) {
    return this.stub.handle('updateRole', { ...request });
  }
  deactivateRole(request: identityV1.DeactivateRoleRequest) {
    return this.stub.handle('deactivateRole', { ...request });
  }
}

@Controller()
@identityV1.AccountServiceControllerMethods()
class StubAccountController implements identityV1.AccountServiceController {
  constructor(@Inject(STUB) private readonly stub: IdentityStub) {}
  getMe(request: identityV1.GetMeRequest) {
    return this.stub.handle('getMe', { ...request });
  }
  updateMe(request: identityV1.UpdateMeRequest) {
    return this.stub.handle('updateMe', { ...request });
  }
  changeEmail(request: identityV1.ChangeEmailRequest) {
    return this.stub.handle('changeEmail', { ...request });
  }
  confirmEmail(request: identityV1.ConfirmEmailRequest) {
    return this.stub.handle('confirmEmail', { ...request });
  }
  requestDeletion(request: identityV1.RequestDeletionRequest) {
    return this.stub.handle('requestDeletion', { ...request });
  }
  cancelDeletion(request: identityV1.CancelDeletionRequest) {
    return this.stub.handle('cancelDeletion', { ...request });
  }
}

// Fiche client
@Controller()
@identityV1.CustomerAdminServiceControllerMethods()
class StubCustomerAdminController implements identityV1.CustomerAdminServiceController {
  constructor(@Inject(STUB) private readonly stub: IdentityStub) {}
  searchCustomers(request: identityV1.SearchCustomersRequest) {
    return this.stub.handle('searchCustomers', { ...request });
  }
  getCustomer(request: identityV1.GetCustomerRequest) {
    return this.stub.handle('getCustomer', { ...request });
  }
  getCustomerOrganization(request: identityV1.GetCustomerOrganizationRequest) {
    return this.stub.handle('getCustomerOrganization', { ...request });
  }
}

/** Clés de test : jetons d'accès (publiés par la source JWKS) et jetons de service. */
export class TestKeys {
  private constructor(
    readonly accessKey: KeyLike,
    readonly accessJwk: PublicSigningKey,
    private readonly serviceKey: KeyLike,
    readonly serviceJwks: JSONWebKeySet,
  ) {}

  static async create(): Promise<TestKeys> {
    const access = await generateKeyPair('ES256');
    const service = await generateKeyPair('ES256');
    const a = await exportJWK(access.publicKey);
    const s = await exportJWK(service.publicKey);
    return new TestKeys(
      access.privateKey,
      { kid: 'k-test', kty: 'EC', crv: 'P-256', x: a.x!, y: a.y!, alg: 'ES256', use: 'sig' },
      service.privateKey,
      { keys: [{ ...s, kid: 'svc', alg: 'ES256', use: 'sig' }] },
    );
  }

  /** Source JWKS de la gateway : les clés publiques des jetons d'accès. */
  jwksSource(): JwksSource & { calls: number } {
    const source = {
      calls: 0,
      fetch: async () => {
        source.calls += 1;
        return [this.accessJwk];
      },
    };
    return source;
  }

  /** Jetons de service signés sur place, au nom de la gateway (ADR-022). */
  serviceTokens(): ServiceTokenProvider {
    return {
      getToken: (audience: string) =>
        new SignJWT({ token_use: 'service' })
          .setProtectedHeader({ alg: 'ES256', kid: 'svc' })
          .setIssuer('ksp-identity')
          .setSubject('gateway')
          .setAudience(audience)
          .setJti('0192f1c4-0000-7000-8000-000000000001')
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(this.serviceKey),
    };
  }

  /** Jeton d'accès conforme au contrat (contracts/tokens/access-token.v1.schema.json). */
  accessToken(
    options: {
      expiresIn?: string | number;
      key?: KeyLike;
      kid?: string;
      claims?: Record<string, unknown>;
      /** Autre utilisateur que USER_ID (compteurs de limites par utilisateur distincts). */
      subject?: string;
    } = {},
  ): Promise<string> {
    return new SignJWT({
      client_id: 'web',
      jti: '0192f1c4-0000-7000-8000-000000000002',
      token_use: 'access',
      sid: SESSION_ID,
      ctx: 'personal',
      roles: [{ role: 'customer', scopeType: 'personal' }],
      mfa: false,
      auth_time: Math.floor(Date.now() / 1000),
      ...options.claims,
    })
      .setProtectedHeader({ alg: 'ES256', kid: options.kid ?? 'k-test', typ: 'at+jwt' })
      .setIssuer('ksp-identity')
      .setAudience('ksp-api')
      .setSubject(options.subject ?? USER_ID)
      .setIssuedAt()
      .setExpirationTime(options.expiresIn ?? '15m')
      .sign(options.key ?? this.accessKey);
  }
}

export interface IdentityServer {
  stub: IdentityStub;
  url: string;
  close(): Promise<void>;
}

export async function startIdentityStub(keys: TestKeys): Promise<IdentityServer> {
  const stub = new IdentityStub();

  @Module({
    controllers: [
      StubAuthController,
      StubAccountController,
      StubOrganizationController,
      StubOrganizationAdminController,
      StubAccountAdminController,
      // Fiche client
      StubCustomerAdminController,
    ],
    providers: [{ provide: STUB, useValue: stub }],
  })
  class StubModule {}

  const port = await freePort();
  const app: INestMicroservice = await NestFactory.createMicroservice<MicroserviceOptions>(StubModule, {
    ...grpcServerOptions(['identity'], port),
    logger: false,
  });
  app.useGlobalFilters(new GrpcExceptionFilter());
  app.useGlobalInterceptors(
    new GrpcContextInterceptor(
      new ServiceTokenVerifier({
        audience: 'identity',
        issuer: 'ksp-identity',
        keys: createLocalJWKSet(keys.serviceJwks),
      }),
    ),
  );
  await app.listen();
  return { stub, url: `127.0.0.1:${port}`, close: () => app.close() };
}

export const ORIGINS = {
  web: 'https://ksp.bj',
  backoffice: 'https://admin.ksp.bj',
};

/** La gateway complète, avec la même chaîne HTTP qu'en production. */
/** Adresse gRPC où rien n'écoute : les routes du service répondent 503. */
export const UNREACHABLE_GRPC_URL = '127.0.0.1:1';

export async function startGateway(options: {
  identityUrl: string;
  /** Service cleaning simulé (cleaning-stub.ts) ; sans lui, les routes du Nettoyage répondent 503. */
  cleaningUrl?: string;
  /** Service billing simulé (billing-stub.ts) ; sans lui, les routes de facturation répondent 503. */
  billingUrl?: string;
  /** Service payment simulé (payment-stub.ts) ; sans lui, les routes du paiement répondent 503. */
  paymentUrl?: string;
  /** Service notification simulé (notification-stub.ts) ; sans lui, ses routes répondent 503. */
  notificationUrl?: string;
  /** Service file simulé (file-stub.ts) ; sans lui, les routes des fichiers répondent 503. */
  fileUrl?: string;
  /** Service wallet simulé (wallet-stub.ts) ; sans lui, les routes du portefeuille répondent 503. */
  walletUrl?: string;
  /** Service document simulé (document-stub.ts) ; sans lui, les routes des documents répondent 503. */
  documentUrl?: string;
  /** Service recovery simulé (recovery-stub.ts) ; sans lui, les routes du recouvrement répondent 503. */
  recoveryUrl?: string;
  keys: TestKeys;
  env?: Record<string, string>;
  jwks?: JwksSource;
}): Promise<NestExpressApplication> {
  const config = loadConfig(configSchema, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    IDENTITY_GRPC_URL: options.identityUrl,
    // Service non simulé : adresse sans serveur (connexion refusée), aussi acceptée en production.
    CLEANING_GRPC_URL: options.cleaningUrl ?? UNREACHABLE_GRPC_URL,
    BILLING_GRPC_URL: options.billingUrl ?? UNREACHABLE_GRPC_URL,
    PAYMENT_GRPC_URL: options.paymentUrl ?? UNREACHABLE_GRPC_URL,
    NOTIFICATION_GRPC_URL: options.notificationUrl ?? UNREACHABLE_GRPC_URL,
    FILE_GRPC_URL: options.fileUrl ?? UNREACHABLE_GRPC_URL,
    WALLET_GRPC_URL: options.walletUrl ?? UNREACHABLE_GRPC_URL,
    DOCUMENT_GRPC_URL: options.documentUrl ?? UNREACHABLE_GRPC_URL,
    RECOVERY_GRPC_URL: options.recoveryUrl ?? UNREACHABLE_GRPC_URL,
    CORS_WEB_ORIGINS: `${ORIGINS.web},https://shop.ksp.bj,https://print.ksp.bj`,
    CORS_BACKOFFICE_ORIGINS: ORIGINS.backoffice,
    ...options.env,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] })
    .overrideProvider(JWKS_SOURCE)
    .useValue(options.jwks ?? options.keys.jwksSource())
    .overrideProvider(SERVICE_TOKEN_PROVIDER)
    .useValue(options.keys.serviceTokens())
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: false });
  configureHttpApp(app, config);
  await app.init();
  return app;
}

/** Erreur métier telle qu'identity la lève. */
export function identityError(error: AppError): () => Promise<never> {
  return () => Promise.reject(error);
}
