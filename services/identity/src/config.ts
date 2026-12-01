import {
  baseServiceConfigSchema,
  fieldKeyringEnv,
  refuseDevelopmentSecrets,
  requireFieldKeysInProduction,
  requireGrpcAddressesInProduction,
} from '@ksp/platform';
import { z } from 'zod';
import { type MfaPolicy } from './domain/mfa/mfa-challenge';
import { type OtpPolicy } from './domain/otp/otp-policy';
import { type SessionCategory, type SessionPolicy } from './domain/session/session-policy';
import { type DeletionPolicy } from './domain/user/account-deletion';

/**
 * Secrets de développement du .env.example : connus de tous, refusés en production (ADR-050).
 * Le test de configuration vérifie qu'ils restent ceux du fichier.
 */
export const DEV_SECRETS = {
  OTP_HMAC_SECRET: 'dev-only-otp-hmac-secret-change-me-0123456789',
  IDENTITY_MFA_ENCRYPTION_KEY: 'ZGV2LW9ubHktbWZhLWtleS1jaGFuZ2UtbWUtMDEyMzQ=',
} as const;

/**
 * Configuration du service : variables communes, plus celles propres à identity.
 * Les règles des codes reprennent les valeurs du cahier des charges Identité (partie 4).
 */
export const configSchema = baseServiceConfigSchema
  .safeExtend({
    /** Clé secrète du HMAC des codes : sans elle, une fuite de la base ne révèle aucun code. */
    OTP_HMAC_SECRET: z.string().min(32, 'OTP_HMAC_SECRET doit faire au moins 32 caractères.'),
    OTP_CODE_LENGTH: z.coerce.number().int().min(4).max(8).default(6),
    OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
    OTP_RESEND_DELAY_SECONDS: z.coerce.number().int().nonnegative().default(60),
    OTP_MAX_PER_HOUR: z.coerce.number().int().positive().default(5),
    OTP_MAX_PER_DAY: z.coerce.number().int().positive().default(10),
    OTP_BLOCK_SECONDS: z.coerce.number().int().positive().default(3600),
    /**
     * Validité du code de confirmation de l'e-mail du profil : 15 minutes, un e-mail arrivant moins
     * vite qu'un message WhatsApp. Les autres règles (longueur, essais, limites) sont celles des codes.
     */
    EMAIL_OTP_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    /**
     * Clés de signature des jetons (ADR-020), fournies par le coffre à secrets : liste JSON
     * [{ kid, status: next | active | retired, privateKeyPem }]. Vide hors production : clé temporaire.
     */
    IDENTITY_SIGNING_KEYS: z.string().optional(),
    /** Durée de vie d'un jeton d'accès (cahier des charges Identité, partie 4 : 15 minutes). */
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    /**
     * Services autorisés à demander des jetons de service (ADR-022), fournis par le coffre :
     * { "<service>": { "secretSha256": "<hex>", "audiences": ["<service appelé>", …] } }.
     */
    SERVICE_CLIENTS: z.string().optional(),
    /** Durée de vie d'un jeton de service : 5 minutes. */
    SERVICE_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    /** Durée du jeton de renouvellement des sites et applications : 30 jours, prolongée à chaque usage. */
    REFRESH_TOKEN_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(30 * 24 * 3600),
    /**
     * Délai de grâce d'un jeton de renouvellement remplacé (ADR-050) : pendant ces secondes, il renvoie
     * le même successeur (onglets qui renouvellent ensemble) ; au-delà, il signale un vol.
     */
    REFRESH_TOKEN_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),
    /** Sessions simultanées des sites et applications ; au-delà, la plus ancienne est révoquée. */
    MAX_SESSIONS: z.coerce.number().int().positive().default(5),
    /** Sessions du back-office : 12 heures sans prolongation, 2 sessions, fermeture après 30 minutes d'inactivité. */
    BACKOFFICE_REFRESH_TOKEN_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(12 * 3600),
    BACKOFFICE_MAX_SESSIONS: z.coerce.number().int().positive().default(2),
    BACKOFFICE_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(1800),
    /**
     * Clé AES-256-GCM des secrets de double authentification (32 octets en base64), fournie par le
     * coffre à secrets. Obligatoire en production ; vide ailleurs : clé temporaire. Rotation : liste
     * `id:clé` séparée par des virgules, la première chiffre, les suivantes relisent (FieldCipher du kit).
     */
    IDENTITY_MFA_ENCRYPTION_KEY: fieldKeyringEnv('IDENTITY_MFA_ENCRYPTION_KEY'),
    /** Durée de vie du jeton de double authentification : 5 minutes. */
    MFA_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    /** Codes faux acceptés par jeton de double authentification ; au-delà, il est annulé. */
    MFA_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
    /** Après une réinitialisation, délai pour reconfigurer l'application (1 heure, ADR-050). */
    MFA_RESET_ENROLLMENT_SECONDS: z.coerce
      .number()
      .int()
      .min(300)
      .max(7 * 24 * 3600)
      .default(3600),
    /** Adresse gRPC du service notification (envoi des codes, ADR-014). */
    NOTIFICATION_GRPC_URL: z.string().min(1).default('localhost:50052'),
    /** Suppression du compte (UC-ID-11, ADR-036) : délai entre la demande et l'anonymisation, en jours. */
    ACCOUNT_DELETION_DELAY_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    /**
     * Services interrogés avant une suppression (ksp.common.v1.ObligationService) : « nom=hôte:port »
     * séparés par des virgules. Un service injoignable refuse la demande.
     */
    OBLIGATION_SERVICES: z
      .string()
      .default(
        'cleaning=localhost:50053,billing=localhost:50054,payment=localhost:50055,wallet=localhost:50057,recovery=localhost:50060',
      ),
    /** Délai de réponse de chaque service interrogé : sous le délai de la gateway (3 secondes). */
    OBLIGATION_CHECK_DEADLINE_MS: z.coerce.number().int().positive().default(1500),
    /** Passage de la tâche d'anonymisation ; 0 : tâche désactivée. */
    ACCOUNT_DELETION_INTERVAL_MS: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(15 * 60_000),
    /** Une suppression échue mais reportée est recontrôlée au plus une fois par ce délai, en minutes. */
    ACCOUNT_DELETION_RECHECK_MINUTES: z.coerce.number().int().positive().default(60),
    /** Comptes traités au plus par passage. */
    ACCOUNT_DELETION_BATCH_SIZE: z.coerce.number().int().positive().max(500).default(50),
    // Fiche client
    /**
     * Catalogue des permissions d'identity (R-RB-01), enregistré au démarrage : délai avant un nouvel
     * essai après un échec ; 0 : enregistrement désactivé.
     */
    IDENTITY_CATALOG_RETRY_MS: z.coerce.number().int().nonnegative().default(30_000),
  })
  .superRefine((cfg, ctx) => {
    // Adresses gRPC des services appelés : jamais localhost en production (ADR-051).
    requireGrpcAddressesInProduction(cfg, ctx);
    // Clé des secrets de double authentification : absente en production, le service ne démarre pas.
    requireFieldKeysInProduction(cfg, ctx, ['IDENTITY_MFA_ENCRYPTION_KEY']);
    refuseDevelopmentSecrets(cfg, ctx, DEV_SECRETS);
  });

export type ServiceConfig = z.infer<typeof configSchema>;

export function sessionPolicyFrom(config: ServiceConfig): SessionPolicy {
  return { refreshTtlSeconds: config.REFRESH_TOKEN_TTL_SECONDS, maxSessions: config.MAX_SESSIONS };
}

export function backofficeSessionPolicyFrom(config: ServiceConfig): SessionPolicy {
  return {
    refreshTtlSeconds: config.BACKOFFICE_REFRESH_TOKEN_TTL_SECONDS,
    maxSessions: config.BACKOFFICE_MAX_SESSIONS,
    slidingExpiry: false,
    idleTimeoutSeconds: config.BACKOFFICE_IDLE_TIMEOUT_SECONDS,
  };
}

export function sessionPoliciesFrom(config: ServiceConfig): Record<SessionCategory, SessionPolicy> {
  return { customer: sessionPolicyFrom(config), backoffice: backofficeSessionPolicyFrom(config) };
}

export function mfaPolicyFrom(config: ServiceConfig): MfaPolicy {
  return { tokenTtlSeconds: config.MFA_TOKEN_TTL_SECONDS, maxAttempts: config.MFA_MAX_ATTEMPTS };
}

export function otpPolicyFrom(config: ServiceConfig): OtpPolicy {
  return {
    codeLength: config.OTP_CODE_LENGTH,
    ttlSeconds: config.OTP_TTL_SECONDS,
    maxAttempts: config.OTP_MAX_ATTEMPTS,
    resendDelaySeconds: config.OTP_RESEND_DELAY_SECONDS,
    maxPerHour: config.OTP_MAX_PER_HOUR,
    maxPerDay: config.OTP_MAX_PER_DAY,
    blockSeconds: config.OTP_BLOCK_SECONDS,
  };
}

/** Règles du code de confirmation de l'e-mail : celles des codes, avec sa propre validité. */
export function emailOtpPolicyFrom(config: ServiceConfig): OtpPolicy {
  return { ...otpPolicyFrom(config), ttlSeconds: config.EMAIL_OTP_TTL_SECONDS };
}

/** Règles de la suppression du compte (UC-ID-11, ADR-036). */
export function deletionPolicyFrom(config: ServiceConfig): DeletionPolicy {
  return {
    delayDays: config.ACCOUNT_DELETION_DELAY_DAYS,
    recheckMinutes: config.ACCOUNT_DELETION_RECHECK_MINUTES,
    batchSize: config.ACCOUNT_DELETION_BATCH_SIZE,
  };
}
