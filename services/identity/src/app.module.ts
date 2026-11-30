import { FindAccountByPhoneUseCase } from './application/account-admin/find-account-by-phone.use-case';
import {
  AccountDetails,
  ChangeAccountStatusUseCase,
  GetAccountUseCase,
  GrantAccountRoleUseCase,
  ListAssignableRolesUseCase,
  ResetAccountMfaUseCase,
  RevokeAccountRoleUseCase,
  SearchAccountsUseCase,
} from './application/account-admin/account-admin.use-cases';
import { commonV1, notificationV1 } from '@ksp/contracts';
import { FieldCipher, GrpcCaller, grpcClientOptions, PlatformModule } from '@ksp/platform';
import { type DynamicModule, Logger, Module } from '@nestjs/common';
import {
  type ClientGrpc,
  type ClientOptions,
  ClientProxyFactory,
  ClientsModule,
} from '@nestjs/microservices';
import { GetMeUseCase, UpdateMeUseCase } from './application/account/account.use-cases';
import { ActiveContexts } from './application/context/active-contexts';
import {
  AnonymizeDueAccountsUseCase,
  CancelDeletionUseCase,
  RequestDeletionUseCase,
} from './application/deletion/account-deletion.use-cases';
import { GetOrganizationsUseCase } from './application/directory/get-organizations.use-case';
import { GetUsersUseCase } from './application/directory/get-users.use-case';
import {
  EnsureUserByPhoneUseCase,
  FindUserByPhoneUseCase,
} from './application/provisioning/phone-accounts.use-cases';
import { ChangeEmailUseCase } from './application/email/change-email.use-case';
import { ConfirmEmailUseCase } from './application/email/confirm-email.use-case';
import { PendingEmails } from './application/email/pending-email';
import { BackofficeSessionOpener } from './application/mfa/backoffice-session-opener';
import { ConfirmTotpUseCase } from './application/mfa/confirm-totp.use-case';
import { EnrollTotpUseCase } from './application/mfa/enroll-totp.use-case';
import { MfaStepGuard } from './application/mfa/mfa-step-guard';
import { OpenMfaChallenge } from './application/mfa/open-mfa-challenge';
import { VerifyMfaUseCase } from './application/mfa/verify-mfa.use-case';
import {
  DecideOrganizationUseCase,
  GetOrganizationUseCase,
  ListOrganizationsUseCase,
} from './application/organization/organization-admin.use-cases';
import {
  ChangeOrganizationBillingEmailUseCase,
  ConfirmOrganizationBillingEmailUseCase,
  CreateOrganizationUseCase,
  GetMyOrganizationUseCase,
  ListMyOrganizationsUseCase,
} from './application/organization/organization.use-cases';
import { RequestOtpUseCase } from './application/otp/request-otp.use-case';
import { IssueServiceTokenUseCase } from './application/service-token/issue-service-token.use-case';
import { LogoutUseCase } from './application/session/logout.use-case';
import { RefreshSessionUseCase } from './application/session/refresh-session.use-case';
import { SwitchContextUseCase } from './application/session/switch-context.use-case';
import { VerifyOtpUseCase } from './application/session/verify-otp.use-case';
import { AccessTokenIssuer } from './application/token/access-token-issuer';
import { GetSigningKeysUseCase } from './application/token/get-signing-keys.use-case';
import {
  backofficeSessionPolicyFrom,
  deletionPolicyFrom,
  emailOtpPolicyFrom,
  mfaPolicyFrom,
  otpPolicyFrom,
  type ServiceConfig,
  sessionPoliciesFrom,
  sessionPolicyFrom,
} from './config';
import { TOTP_DEFAULTS } from './domain/mfa/totp';
import {
  GrpcObligationChecker,
  parseObligationServices,
} from './infrastructure/deletion/grpc-obligation-checker';
import { PrismaAccountDeletionRepository } from './infrastructure/deletion/prisma-account-deletion.repository';
import {
  ACCOUNT_DELETION_INTERVAL_MS,
  AccountDeletionSchedulerService,
} from './infrastructure/scheduling/account-deletion-scheduler.service';
import { NotificationEmailCodeSender } from './infrastructure/email/notification-email-code-sender';
import { PrismaEmailVerificationRepository } from './infrastructure/email/prisma-email-verification.repository';
import { PrismaAccountAdminRepository } from './infrastructure/account-admin/prisma-account-admin.repository';
import { CryptoMfaTokenGenerator, CryptoRecoveryCodes } from './infrastructure/mfa/crypto-mfa-secrets';
import { HmacTotpGenerator } from './infrastructure/mfa/hmac-totp-generator';
import { PrismaMfaRepository } from './infrastructure/mfa/prisma-mfa.repository';
import { PrismaRoleRepository } from './infrastructure/role/prisma-role.repository';
import { PrismaRbacRepository } from './infrastructure/rbac/prisma-rbac.repository';
import {
  GetCatalogUseCase,
  ListPermissionsUseCase,
  RegisterCatalogUseCase,
} from './application/rbac/catalog.use-cases';
import {
  CreateRoleUseCase,
  DeactivateRoleUseCase,
  GetRoleUseCase,
  UpdateRoleUseCase,
} from './application/rbac/managed-roles.use-cases';
import {
  CheckPermissionUseCase,
  GrantRoleUseCase,
  ListStaffByPermissionUseCase,
  RevokeRoleUseCase,
} from './application/rbac/service-roles.use-cases';
import { OutboxRelayService } from './infrastructure/messaging/outbox-relay.service';
import { PrismaOrganizationRepository } from './infrastructure/organization/prisma-organization.repository';
import { CryptoOtpCodeGenerator } from './infrastructure/otp/crypto-otp-code-generator';
import { HmacOtpHasher } from './infrastructure/otp/hmac-otp-hasher';
import { NotificationOtpSender } from './infrastructure/otp/notification-otp-sender';
import { PrismaOtpChallengeRepository } from './infrastructure/otp/prisma-otp-challenge.repository';
import { PrismaPendingAccountRepository } from './infrastructure/provisioning/prisma-pending-account.repository';
import { PrismaService } from './infrastructure/prisma/prisma.service';
import { ConfigServiceClientRegistry } from './infrastructure/service-token/config-service-client-registry';
import { AccountAdminGrpcController } from './interfaces/grpc/account-admin.controller';
import { LocalServiceTokenProvider } from './infrastructure/service-token/local-service-token-provider';
import {
  CryptoRefreshTokenGenerator,
  hashRefreshToken,
  HmacRefreshTokenSuccessor,
} from './infrastructure/session/crypto-refresh-token-generator';
import { PrismaLoginRepository } from './infrastructure/session/prisma-login.repository';
import { PrismaSessionStore } from './infrastructure/session/prisma-session.store';
import { SystemClock, UuidV7Generator } from './infrastructure/system/system';
import { KeyRingSigner } from './infrastructure/token/key-ring-signer';
import { AccountGrpcController } from './interfaces/grpc/account.controller';
import { AuthGrpcController } from './interfaces/grpc/auth.controller';
import { IdentityGrpcController } from './interfaces/grpc/identity.controller';
import {
  OrganizationAdminGrpcController,
  OrganizationGrpcController,
} from './interfaces/grpc/organization.controllers';
import { JwksHttpController } from './interfaces/http/jwks.controller';
import { OAuthTokenHttpController } from './interfaces/http/oauth-token.controller';
// Fiche client
import {
  GetCustomerOrganizationUseCase,
  GetCustomerUseCase,
  SearchCustomersUseCase,
} from './application/customer/customer.use-cases';
import { PrismaCustomerRepository } from './infrastructure/customer/prisma-customer.repository';
import {
  IDENTITY_CATALOG_RETRY_MS,
  IdentityCatalogRegistrationService,
} from './infrastructure/rbac/identity-catalog-registration.service';
import { CustomerAdminGrpcController } from './interfaces/grpc/customer-admin.controller';

const NOTIFICATION_CLIENT = Symbol('NOTIFICATION_CLIENT');
const OTP_SENDER = Symbol('OTP_SENDER');
const EMAIL_CODE_SENDER = Symbol('EMAIL_CODE_SENDER');
const TOKEN_SIGNER = Symbol('TOKEN_SIGNER');
const SECRET_CIPHER = Symbol('SECRET_CIPHER');
const OBLIGATION_CHECKER = Symbol('OBLIGATION_CHECKER');

/**
 * Client gRPC de ksp.common.v1.ObligationService pour un service de la configuration
 * (OBLIGATION_SERVICES) : la liste peut s'allonger sans changer de code.
 */
function obligationClient(service: string, url: string): commonV1.ObligationServiceClient {
  const { name: _name, ...options } = grpcClientOptions(`obligation:${service}`, 'obligation', url);
  const proxy = ClientProxyFactory.create(options as ClientOptions) as unknown as ClientGrpc;
  return proxy.getService<commonV1.ObligationServiceClient>(commonV1.OBLIGATION_SERVICE_NAME);
}

/** Racine de composition : relie chaque cas d'usage à ses adaptateurs. */
@Module({})
export class AppModule {
  static forRoot(config: ServiceConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config),
        ClientsModule.register([
          grpcClientOptions(NOTIFICATION_CLIENT, 'notification', config.NOTIFICATION_GRPC_URL),
        ]),
      ],
      controllers: [
        IdentityGrpcController,
        AuthGrpcController,
        AccountGrpcController,
        OrganizationGrpcController,
        OrganizationAdminGrpcController,
        AccountAdminGrpcController,
        JwksHttpController,
        OAuthTokenHttpController,
        // Fiche client
        CustomerAdminGrpcController,
      ],
      providers: [
        PrismaService,
        OutboxRelayService,
        PrismaOtpChallengeRepository,
        {
          // Chargé au démarrage : une configuration de clés invalide empêche le service de démarrer.
          provide: TOKEN_SIGNER,
          useFactory: async () => {
            const signer = await KeyRingSigner.fromConfig(config.IDENTITY_SIGNING_KEYS, config.NODE_ENV);
            if (signer.ephemeral) {
              new Logger('KeyRingSigner').warn(
                'Aucune clé configurée : clé de signature temporaire, les sessions ne survivront pas au redémarrage.',
              );
            }
            return signer;
          },
        },
        {
          provide: GetSigningKeysUseCase,
          inject: [TOKEN_SIGNER],
          useFactory: (signer: KeyRingSigner) => new GetSigningKeysUseCase(signer),
        },
        {
          provide: AccessTokenIssuer,
          inject: [TOKEN_SIGNER, PrismaRoleRepository],
          useFactory: (signer: KeyRingSigner, roles: PrismaRoleRepository) =>
            new AccessTokenIssuer(
              signer,
              new UuidV7Generator(),
              new SystemClock(),
              config.ACCESS_TOKEN_TTL_SECONDS,
              // Permissions des rôles de terrain dans le jeton des applications (R-RB-07).
              roles,
            ),
        },
        {
          provide: IssueServiceTokenUseCase,
          inject: [TOKEN_SIGNER],
          useFactory: (signer: KeyRingSigner) =>
            new IssueServiceTokenUseCase(
              ConfigServiceClientRegistry.fromConfig(config.SERVICE_CLIENTS),
              signer,
              new UuidV7Generator(),
              new SystemClock(),
              config.SERVICE_TOKEN_TTL_SECONDS,
            ),
        },
        {
          provide: OTP_SENDER,
          inject: [NOTIFICATION_CLIENT, IssueServiceTokenUseCase],
          useFactory: (grpc: ClientGrpc, serviceTokens: IssueServiceTokenUseCase) =>
            new NotificationOtpSender(
              grpc.getService<notificationV1.NotificationServiceClient>(
                notificationV1.NOTIFICATION_SERVICE_NAME,
              ),
              new GrpcCaller({
                target: 'notification',
                serviceTokenProvider: new LocalServiceTokenProvider(serviceTokens),
              }),
            ),
        },
        {
          provide: RequestOtpUseCase,
          inject: [PrismaOtpChallengeRepository, OTP_SENDER],
          useFactory: (challenges: PrismaOtpChallengeRepository, sender: NotificationOtpSender) =>
            new RequestOtpUseCase(
              challenges,
              sender,
              new HmacOtpHasher(config.OTP_HMAC_SECRET),
              new CryptoOtpCodeGenerator(),
              new UuidV7Generator(),
              new SystemClock(),
              otpPolicyFrom(config),
            ),
        },
        PrismaLoginRepository,
        // Compte d'un numéro lu ou créé pour cleaning (FindUserByPhone, EnsureUserByPhone ; R-AG-02).
        PrismaPendingAccountRepository,
        {
          provide: FindUserByPhoneUseCase,
          inject: [PrismaLoginRepository],
          useFactory: (accounts: PrismaLoginRepository) => new FindUserByPhoneUseCase(accounts),
        },
        {
          provide: EnsureUserByPhoneUseCase,
          inject: [PrismaLoginRepository, PrismaPendingAccountRepository],
          useFactory: (accounts: PrismaLoginRepository, pending: PrismaPendingAccountRepository) =>
            new EnsureUserByPhoneUseCase(accounts, pending, new UuidV7Generator(), new SystemClock()),
        },
        PrismaRoleRepository,
        PrismaRbacRepository,
        PrismaMfaRepository,
        {
          // Chargée au démarrage : une clé absente en production empêche le service de démarrer ; ailleurs,
          // le kit journalise un avertissement (clé temporaire : applications d'authentification perdues
          // au redémarrage).
          provide: SECRET_CIPHER,
          useFactory: () =>
            FieldCipher.fromConfig(
              config.IDENTITY_MFA_ENCRYPTION_KEY,
              config.NODE_ENV,
              'IDENTITY_MFA_ENCRYPTION_KEY',
            ),
        },
        {
          provide: OpenMfaChallenge,
          inject: [PrismaRoleRepository, PrismaMfaRepository],
          useFactory: (roles: PrismaRoleRepository, mfa: PrismaMfaRepository) =>
            new OpenMfaChallenge(
              roles,
              mfa,
              mfa,
              new CryptoMfaTokenGenerator(),
              new UuidV7Generator(),
              mfaPolicyFrom(config),
            ),
        },
        {
          provide: MfaStepGuard,
          inject: [PrismaMfaRepository, PrismaLoginRepository, PrismaRoleRepository],
          useFactory: (
            mfa: PrismaMfaRepository,
            logins: PrismaLoginRepository,
            roles: PrismaRoleRepository,
          ) =>
            new MfaStepGuard(
              mfa,
              new CryptoMfaTokenGenerator(),
              logins,
              roles,
              logins,
              new UuidV7Generator(),
              mfaPolicyFrom(config),
            ),
        },
        {
          provide: BackofficeSessionOpener,
          inject: [PrismaMfaRepository, AccessTokenIssuer],
          useFactory: (mfa: PrismaMfaRepository, accessTokens: AccessTokenIssuer) =>
            new BackofficeSessionOpener(
              mfa,
              new CryptoRefreshTokenGenerator(),
              accessTokens,
              new UuidV7Generator(),
              backofficeSessionPolicyFrom(config),
            ),
        },
        {
          provide: EnrollTotpUseCase,
          inject: [MfaStepGuard, PrismaMfaRepository, SECRET_CIPHER],
          useFactory: (guard: MfaStepGuard, mfa: PrismaMfaRepository, cipher: FieldCipher) =>
            new EnrollTotpUseCase(
              guard,
              mfa,
              new HmacTotpGenerator(),
              cipher,
              new UuidV7Generator(),
              new SystemClock(),
              TOTP_DEFAULTS,
            ),
        },
        {
          provide: ConfirmTotpUseCase,
          inject: [MfaStepGuard, PrismaMfaRepository, SECRET_CIPHER, BackofficeSessionOpener],
          useFactory: (
            guard: MfaStepGuard,
            mfa: PrismaMfaRepository,
            cipher: FieldCipher,
            opener: BackofficeSessionOpener,
          ) => {
            const recoveryCodes = new CryptoRecoveryCodes(config.OTP_HMAC_SECRET);
            return new ConfirmTotpUseCase(
              guard,
              mfa,
              new HmacTotpGenerator(),
              cipher,
              recoveryCodes,
              recoveryCodes,
              opener,
              new UuidV7Generator(),
              new SystemClock(),
              TOTP_DEFAULTS,
            );
          },
        },
        {
          provide: VerifyMfaUseCase,
          inject: [MfaStepGuard, PrismaMfaRepository, SECRET_CIPHER, BackofficeSessionOpener],
          useFactory: (
            guard: MfaStepGuard,
            mfa: PrismaMfaRepository,
            cipher: FieldCipher,
            opener: BackofficeSessionOpener,
          ) =>
            new VerifyMfaUseCase(
              guard,
              mfa,
              new HmacTotpGenerator(),
              cipher,
              new CryptoRecoveryCodes(config.OTP_HMAC_SECRET),
              opener,
              new SystemClock(),
              TOTP_DEFAULTS,
            ),
        },
        {
          provide: VerifyOtpUseCase,
          inject: [PrismaOtpChallengeRepository, PrismaLoginRepository, AccessTokenIssuer, OpenMfaChallenge],
          useFactory: (
            challenges: PrismaOtpChallengeRepository,
            logins: PrismaLoginRepository,
            accessTokens: AccessTokenIssuer,
            mfa: OpenMfaChallenge,
          ) =>
            new VerifyOtpUseCase(
              challenges,
              logins,
              logins,
              new HmacOtpHasher(config.OTP_HMAC_SECRET),
              new CryptoRefreshTokenGenerator(),
              accessTokens,
              new UuidV7Generator(),
              new SystemClock(),
              otpPolicyFrom(config),
              sessionPolicyFrom(config),
              mfa,
            ),
        },
        PrismaSessionStore,
        PrismaOrganizationRepository,
        {
          provide: RefreshSessionUseCase,
          inject: [PrismaSessionStore, AccessTokenIssuer, PrismaRoleRepository, PrismaOrganizationRepository],
          useFactory: (
            sessions: PrismaSessionStore,
            accessTokens: AccessTokenIssuer,
            roles: PrismaRoleRepository,
            organizations: PrismaOrganizationRepository,
          ) =>
            new RefreshSessionUseCase(
              sessions,
              new HmacRefreshTokenSuccessor(config.OTP_HMAC_SECRET),
              hashRefreshToken,
              accessTokens,
              new UuidV7Generator(),
              new SystemClock(),
              sessionPoliciesFrom(config),
              roles,
              organizations,
              config.REFRESH_TOKEN_REUSE_GRACE_SECONDS,
            ),
        },
        {
          provide: SwitchContextUseCase,
          inject: [PrismaSessionStore, PrismaOrganizationRepository, AccessTokenIssuer],
          useFactory: (
            sessions: PrismaSessionStore,
            organizations: PrismaOrganizationRepository,
            accessTokens: AccessTokenIssuer,
          ) => new SwitchContextUseCase(sessions, organizations, accessTokens, new SystemClock()),
        },
        {
          provide: ActiveContexts,
          inject: [PrismaOrganizationRepository],
          useFactory: (organizations: PrismaOrganizationRepository) => new ActiveContexts(organizations),
        },
        {
          provide: LogoutUseCase,
          inject: [PrismaSessionStore],
          useFactory: (sessions: PrismaSessionStore) => new LogoutUseCase(sessions, new SystemClock()),
        },
        PrismaEmailVerificationRepository,
        {
          provide: PendingEmails,
          inject: [PrismaEmailVerificationRepository],
          useFactory: (verifications: PrismaEmailVerificationRepository) =>
            new PendingEmails(verifications, new SystemClock(), emailOtpPolicyFrom(config).maxAttempts),
        },
        {
          provide: GetMeUseCase,
          inject: [PrismaLoginRepository, PendingEmails, ActiveContexts],
          useFactory: (
            accounts: PrismaLoginRepository,
            pendingEmails: PendingEmails,
            contexts: ActiveContexts,
          ) => new GetMeUseCase(accounts, pendingEmails, contexts),
        },
        {
          provide: FindAccountByPhoneUseCase,
          inject: [PrismaLoginRepository],
          useFactory: (accounts: PrismaLoginRepository) => new FindAccountByPhoneUseCase(accounts),
        },
        PrismaAccountAdminRepository,
        {
          provide: AccountDetails,
          inject: [PrismaAccountAdminRepository],
          useFactory: (accounts: PrismaAccountAdminRepository) => new AccountDetails(accounts),
        },
        {
          provide: SearchAccountsUseCase,
          inject: [PrismaAccountAdminRepository],
          useFactory: (accounts: PrismaAccountAdminRepository) => new SearchAccountsUseCase(accounts),
        },
        {
          provide: GetAccountUseCase,
          inject: [AccountDetails],
          useFactory: (details: AccountDetails) => new GetAccountUseCase(details),
        },
        {
          provide: ListAssignableRolesUseCase,
          inject: [PrismaAccountAdminRepository],
          useFactory: (accounts: PrismaAccountAdminRepository) => new ListAssignableRolesUseCase(accounts),
        },
        {
          provide: GrantAccountRoleUseCase,
          inject: [AccountDetails, PrismaRoleRepository],
          useFactory: (details: AccountDetails, roles: PrismaRoleRepository) =>
            new GrantAccountRoleUseCase(details, roles, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: RevokeAccountRoleUseCase,
          inject: [AccountDetails, PrismaAccountAdminRepository, PrismaRoleRepository],
          useFactory: (
            details: AccountDetails,
            accounts: PrismaAccountAdminRepository,
            roles: PrismaRoleRepository,
          ) =>
            new RevokeAccountRoleUseCase(details, accounts, roles, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: ChangeAccountStatusUseCase,
          inject: [AccountDetails, PrismaAccountAdminRepository],
          useFactory: (details: AccountDetails, accounts: PrismaAccountAdminRepository) =>
            new ChangeAccountStatusUseCase(details, accounts, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: ResetAccountMfaUseCase,
          inject: [AccountDetails, PrismaAccountAdminRepository],
          useFactory: (details: AccountDetails, accounts: PrismaAccountAdminRepository) =>
            new ResetAccountMfaUseCase(
              details,
              accounts,
              new UuidV7Generator(),
              new SystemClock(),
              config.MFA_RESET_ENROLLMENT_SECONDS,
            ),
        },
        // RBAC dynamique (ADR-057) : catalogue, rôles gérés, rôles et permissions pour les services.
        {
          provide: RegisterCatalogUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) =>
            new RegisterCatalogUseCase(rbac, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: GetCatalogUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) => new GetCatalogUseCase(rbac),
        },
        {
          provide: ListPermissionsUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) => new ListPermissionsUseCase(rbac),
        },
        {
          provide: GetRoleUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) => new GetRoleUseCase(rbac),
        },
        {
          provide: CreateRoleUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) =>
            new CreateRoleUseCase(rbac, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: UpdateRoleUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) =>
            new UpdateRoleUseCase(rbac, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: DeactivateRoleUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (rbac: PrismaRbacRepository) =>
            new DeactivateRoleUseCase(rbac, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: GrantRoleUseCase,
          inject: [PrismaRoleRepository, PrismaRbacRepository],
          useFactory: (roles: PrismaRoleRepository, staff: PrismaRbacRepository) =>
            new GrantRoleUseCase(roles, staff, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: RevokeRoleUseCase,
          inject: [PrismaRoleRepository, PrismaRbacRepository],
          useFactory: (roles: PrismaRoleRepository, staff: PrismaRbacRepository) =>
            new RevokeRoleUseCase(roles, staff, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: ListStaffByPermissionUseCase,
          inject: [PrismaRbacRepository],
          useFactory: (staff: PrismaRbacRepository) => new ListStaffByPermissionUseCase(staff),
        },
        {
          provide: CheckPermissionUseCase,
          inject: [PrismaRoleRepository, PrismaRbacRepository],
          useFactory: (roles: PrismaRoleRepository, staff: PrismaRbacRepository) =>
            new CheckPermissionUseCase(roles, staff),
        },
        {
          provide: GetUsersUseCase,
          inject: [PrismaLoginRepository],
          useFactory: (directory: PrismaLoginRepository) => new GetUsersUseCase(directory),
        },
        {
          provide: GetOrganizationsUseCase,
          inject: [PrismaOrganizationRepository],
          useFactory: (directory: PrismaOrganizationRepository) => new GetOrganizationsUseCase(directory),
        },
        {
          provide: UpdateMeUseCase,
          inject: [PrismaLoginRepository, PendingEmails, ActiveContexts],
          useFactory: (
            accounts: PrismaLoginRepository,
            pendingEmails: PendingEmails,
            contexts: ActiveContexts,
          ) => new UpdateMeUseCase(accounts, pendingEmails, contexts),
        },
        {
          provide: EMAIL_CODE_SENDER,
          inject: [NOTIFICATION_CLIENT, IssueServiceTokenUseCase],
          useFactory: (grpc: ClientGrpc, serviceTokens: IssueServiceTokenUseCase) =>
            new NotificationEmailCodeSender(
              grpc.getService<notificationV1.NotificationServiceClient>(
                notificationV1.NOTIFICATION_SERVICE_NAME,
              ),
              new GrpcCaller({
                target: 'notification',
                serviceTokenProvider: new LocalServiceTokenProvider(serviceTokens),
              }),
            ),
        },
        {
          provide: ChangeEmailUseCase,
          inject: [PrismaLoginRepository, PrismaEmailVerificationRepository, EMAIL_CODE_SENDER],
          useFactory: (
            accounts: PrismaLoginRepository,
            verifications: PrismaEmailVerificationRepository,
            sender: NotificationEmailCodeSender,
          ) =>
            new ChangeEmailUseCase(
              accounts,
              verifications,
              sender,
              new HmacOtpHasher(config.OTP_HMAC_SECRET),
              new CryptoOtpCodeGenerator(),
              new UuidV7Generator(),
              new SystemClock(),
              emailOtpPolicyFrom(config),
            ),
        },
        {
          provide: ConfirmEmailUseCase,
          inject: [PrismaLoginRepository, PrismaEmailVerificationRepository, ActiveContexts],
          useFactory: (
            accounts: PrismaLoginRepository,
            verifications: PrismaEmailVerificationRepository,
            contexts: ActiveContexts,
          ) =>
            new ConfirmEmailUseCase(
              accounts,
              verifications,
              new HmacOtpHasher(config.OTP_HMAC_SECRET),
              new SystemClock(),
              emailOtpPolicyFrom(config),
              contexts,
            ),
        },
        {
          provide: CreateOrganizationUseCase,
          inject: [PrismaOrganizationRepository, PendingEmails],
          useFactory: (organizations: PrismaOrganizationRepository, pendingEmails: PendingEmails) =>
            new CreateOrganizationUseCase(
              organizations,
              pendingEmails,
              new UuidV7Generator(),
              new SystemClock(),
            ),
        },
        {
          provide: ListMyOrganizationsUseCase,
          inject: [PrismaOrganizationRepository, PendingEmails],
          useFactory: (organizations: PrismaOrganizationRepository, pendingEmails: PendingEmails) =>
            new ListMyOrganizationsUseCase(organizations, pendingEmails),
        },
        {
          provide: GetMyOrganizationUseCase,
          inject: [PrismaOrganizationRepository, PendingEmails],
          useFactory: (organizations: PrismaOrganizationRepository, pendingEmails: PendingEmails) =>
            new GetMyOrganizationUseCase(organizations, pendingEmails),
        },
        {
          provide: ChangeOrganizationBillingEmailUseCase,
          inject: [PrismaOrganizationRepository, PrismaEmailVerificationRepository, EMAIL_CODE_SENDER],
          useFactory: (
            organizations: PrismaOrganizationRepository,
            verifications: PrismaEmailVerificationRepository,
            sender: NotificationEmailCodeSender,
          ) =>
            new ChangeOrganizationBillingEmailUseCase(
              organizations,
              verifications,
              sender,
              new HmacOtpHasher(config.OTP_HMAC_SECRET),
              new CryptoOtpCodeGenerator(),
              new UuidV7Generator(),
              new SystemClock(),
              emailOtpPolicyFrom(config),
            ),
        },
        {
          provide: ConfirmOrganizationBillingEmailUseCase,
          inject: [PrismaOrganizationRepository, PrismaEmailVerificationRepository, PendingEmails],
          useFactory: (
            organizations: PrismaOrganizationRepository,
            verifications: PrismaEmailVerificationRepository,
            pendingEmails: PendingEmails,
          ) =>
            new ConfirmOrganizationBillingEmailUseCase(
              organizations,
              verifications,
              pendingEmails,
              new HmacOtpHasher(config.OTP_HMAC_SECRET),
              new SystemClock(),
              emailOtpPolicyFrom(config),
            ),
        },
        {
          provide: ListOrganizationsUseCase,
          inject: [PrismaOrganizationRepository],
          useFactory: (organizations: PrismaOrganizationRepository) =>
            new ListOrganizationsUseCase(organizations),
        },
        {
          provide: GetOrganizationUseCase,
          inject: [PrismaOrganizationRepository],
          useFactory: (organizations: PrismaOrganizationRepository) =>
            new GetOrganizationUseCase(organizations),
        },
        PrismaAccountDeletionRepository,
        {
          // Lu au démarrage : une liste de services mal formée empêche le service de démarrer.
          provide: OBLIGATION_CHECKER,
          inject: [IssueServiceTokenUseCase],
          useFactory: (serviceTokens: IssueServiceTokenUseCase) =>
            new GrpcObligationChecker(
              parseObligationServices(config.OBLIGATION_SERVICES).map(({ service, url }) => ({
                service,
                client: obligationClient(service, url),
                caller: new GrpcCaller({
                  target: service,
                  defaultDeadlineMs: config.OBLIGATION_CHECK_DEADLINE_MS,
                  serviceTokenProvider: new LocalServiceTokenProvider(serviceTokens),
                }),
              })),
              config.OBLIGATION_CHECK_DEADLINE_MS,
            ),
        },
        {
          provide: RequestDeletionUseCase,
          inject: [
            PrismaLoginRepository,
            PrismaAccountDeletionRepository,
            PrismaRoleRepository,
            OBLIGATION_CHECKER,
          ],
          useFactory: (
            accounts: PrismaLoginRepository,
            deletions: PrismaAccountDeletionRepository,
            roles: PrismaRoleRepository,
            obligations: GrpcObligationChecker,
          ) =>
            new RequestDeletionUseCase(
              accounts,
              deletions,
              roles,
              obligations,
              new SystemClock(),
              deletionPolicyFrom(config),
            ),
        },
        {
          provide: CancelDeletionUseCase,
          inject: [
            PrismaSessionStore,
            PrismaLoginRepository,
            PrismaAccountDeletionRepository,
            AccessTokenIssuer,
          ],
          useFactory: (
            sessions: PrismaSessionStore,
            accounts: PrismaLoginRepository,
            deletions: PrismaAccountDeletionRepository,
            accessTokens: AccessTokenIssuer,
          ) => new CancelDeletionUseCase(sessions, accounts, deletions, accessTokens, new SystemClock()),
        },
        {
          provide: AnonymizeDueAccountsUseCase,
          inject: [PrismaAccountDeletionRepository, OBLIGATION_CHECKER],
          useFactory: (deletions: PrismaAccountDeletionRepository, obligations: GrpcObligationChecker) =>
            new AnonymizeDueAccountsUseCase(
              deletions,
              obligations,
              new SystemClock(),
              deletionPolicyFrom(config),
            ),
        },
        { provide: ACCOUNT_DELETION_INTERVAL_MS, useValue: config.ACCOUNT_DELETION_INTERVAL_MS },
        AccountDeletionSchedulerService,
        {
          provide: DecideOrganizationUseCase,
          inject: [PrismaOrganizationRepository],
          useFactory: (organizations: PrismaOrganizationRepository) =>
            new DecideOrganizationUseCase(organizations, new UuidV7Generator(), new SystemClock()),
        },
        // Fiche client : recherche et identité d'un client, catalogue des permissions d'identity.
        PrismaCustomerRepository,
        {
          provide: SearchCustomersUseCase,
          inject: [PrismaCustomerRepository],
          useFactory: (customers: PrismaCustomerRepository) => new SearchCustomersUseCase(customers),
        },
        {
          provide: GetCustomerUseCase,
          inject: [PrismaCustomerRepository],
          useFactory: (customers: PrismaCustomerRepository) =>
            new GetCustomerUseCase(customers, new UuidV7Generator(), new SystemClock()),
        },
        {
          provide: GetCustomerOrganizationUseCase,
          inject: [PrismaCustomerRepository],
          useFactory: (customers: PrismaCustomerRepository) =>
            new GetCustomerOrganizationUseCase(customers, new UuidV7Generator(), new SystemClock()),
        },
        { provide: IDENTITY_CATALOG_RETRY_MS, useValue: config.IDENTITY_CATALOG_RETRY_MS },
        IdentityCatalogRegistrationService,
      ],
    };
  }
}
