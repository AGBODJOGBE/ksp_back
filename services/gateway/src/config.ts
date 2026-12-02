import { requireGrpcAddressesInProduction } from '@ksp/platform';
import { z } from 'zod';
import { type ClientOrigins } from './domain/client/client-kind';
import {
  DEFAULT_AUTHENTICATED_IP_LIMIT,
  DEFAULT_RATE_LIMITS,
  type RateLimitTable,
} from './domain/rate-limit/rate-limits';

/** Liste d'origines séparées par des virgules, chacune de la forme https://hôte[:port], sans chemin. */
const origins = z
  .string()
  .default('')
  .transform((raw) =>
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  )
  .pipe(
    z.array(
      z
        .string()
        .regex(/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/, 'Origine attendue : https://hôte[:port], sans chemin.'),
    ),
  );

/** Variable vide (ligne « NOM= » d'un fichier .env) : considérée comme absente. */
const unset = (value: unknown) => (value === '' ? undefined : value);
const optionalUrl = z.preprocess(unset, z.url().optional());
const optionalText = z.preprocess(unset, z.string().min(1).optional());

const perMinute = (fallback: number) => z.coerce.number().int().positive().default(fallback);

/**
 * Configuration de la gateway. Elle n'a ni base de données, ni RabbitMQ, ni serveur gRPC au lot 1 :
 * le schéma commun des services (baseServiceConfigSchema) ne s'applique donc pas, seules les
 * variables communes sont reprises sous les mêmes noms.
 */
export const configSchema = z
  .object({
    SERVICE_NAME: z.string().min(1).default('gateway'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    /** Port interne, jamais exposé : sondes de santé et métriques (ADR-051). */
    INTERNAL_HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3100),
    /** Délai entre SIGTERM et la fermeture, pendant lequel la sonde « prêt » répond 503 (ADR-051). */
    SHUTDOWN_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(5000),
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalText,

    /** Adresse gRPC d'identity. */
    IDENTITY_GRPC_URL: z.string().min(1).default('localhost:50051'),
    /** Clés publiques d'identity, sur son port HTTP interne (ADR-020). */
    IDENTITY_JWKS_URL: optionalUrl,
    /** Route d'émission des jetons de service d'identity (ADR-022) et secret de la gateway. */
    IDENTITY_TOKEN_URL: optionalUrl,
    SERVICE_CLIENT_SECRET: optionalText,
    /** Adresse gRPC de cleaning (lot 2). */
    CLEANING_GRPC_URL: z.string().min(1).default('localhost:50053'),
    /** Adresse gRPC de billing (lot 2, facturation minimale). */
    BILLING_GRPC_URL: z.string().min(1).default('localhost:50054'),
    /** Adresse gRPC de payment (paiement en ligne, ADR-031). */
    PAYMENT_GRPC_URL: z.string().min(1).default('localhost:50055'),
    /** Adresse gRPC de notification (centre de notifications, ADR-039). */
    NOTIFICATION_GRPC_URL: z.string().min(1).default('localhost:50052'),
    /** Adresse gRPC de file (stockage des fichiers, ADR-038). */
    FILE_GRPC_URL: z.string().min(1).default('localhost:50056'),
    /** Adresse gRPC de wallet (grand livre des fonds des clients, ADR-042). */
    WALLET_GRPC_URL: z.string().min(1).default('localhost:50057'),
    /** Adresse gRPC de document (documents et signature par code, ADR-044). */
    DOCUMENT_GRPC_URL: z.string().min(1).default('localhost:50058'),
    /** Adresse gRPC de recovery (recouvrement, ADR-060) ; injoignable : ses routes répondent 503. */
    RECOVERY_GRPC_URL: z.string().min(1).default('localhost:50060'),
    JWKS_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(600),
    JWKS_RELOAD_COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(30),

    /** Délai d'un appel gRPC (cahier des charges Gateway, partie 4 : 3 secondes). */
    GRPC_DEADLINE_MS: z.coerce.number().int().positive().default(3000),
    /** Taille maximum d'un corps de requête (partie 4 : 1 Mo). */
    MAX_BODY_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(1024 * 1024),

    /** Origines autorisées (UC-GW-14), qui fixent aussi le type de client : sites web et back-office. */
    CORS_WEB_ORIGINS: origins,
    CORS_BACKOFFICE_ORIGINS: origins,
    /**
     * Mandataires de confiance pour lire l'adresse IP du client (réglage « trust proxy » d'Express) :
     * nombre de sauts, ou liste d'adresses et de réseaux (loopback, uniquelocal, 10.42.0.0/16…).
     */
    TRUST_PROXY: optionalText,
    /**
     * Cookie de renouvellement sans Secure ni préfixe __Secure- : uniquement pour un front de
     * développement servi en HTTP hors localhost. Refusé en production.
     */
    REFRESH_COOKIE_INSECURE: z.stringbool().default(false),

    /**
     * Redis des compteurs de limites, partagés par les répliques (ADR-051). Absent : compteurs en
     * mémoire, valables pour une seule instance (développement). Obligatoire en production.
     */
    REDIS_URL: z.preprocess(
      unset,
      z
        .string()
        .regex(/^rediss?:\/\//, 'Adresse redis:// ou rediss://')
        .optional(),
    ),
    RATE_LIMIT_PUBLIC_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.public.limit),
    RATE_LIMIT_AUTHENTICATED_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.authenticated.limit),
    /** Routes connectées, par adresse IP, avant la vérification du jeton (ADR-051). */
    RATE_LIMIT_AUTHENTICATED_IP_PER_MINUTE: perMinute(DEFAULT_AUTHENTICATED_IP_LIMIT.limit),
    RATE_LIMIT_OTP_REQUEST_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.otp_request.limit),
    RATE_LIMIT_OTP_VERIFY_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.otp_verify.limit),
    RATE_LIMIT_MFA_VERIFY_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.mfa_verify.limit),
    RATE_LIMIT_REFRESH_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.refresh.limit),
    RATE_LIMIT_CLEANING_SIMULATION_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.cleaning_simulation.limit),
    RATE_LIMIT_CLEANING_GEOCODING_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.cleaning_geocoding.limit),
    RATE_LIMIT_EMAIL_CODE_REQUEST_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.email_code_request.limit),
    RATE_LIMIT_EMAIL_CODE_VERIFY_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.email_code_verify.limit),
    RATE_LIMIT_ACCOUNT_LOOKUP_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.account_lookup.limit),
    RATE_LIMIT_PAYMENT_CREATE_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.payment_create.limit),
    RATE_LIMIT_PAYMENT_WEBHOOK_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.payment_webhook.limit),
    RATE_LIMIT_PAYMENT_LINK_READ_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.payment_link_read.limit),
    RATE_LIMIT_PAYMENT_LINK_PAY_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.payment_link_pay.limit),
    RATE_LIMIT_FILE_UPLOAD_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.file_upload.limit),
    RATE_LIMIT_DOCUMENT_CODE_REQUEST_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.document_code_request.limit),
    RATE_LIMIT_DOCUMENT_CODE_VERIFY_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.document_code_verify.limit),
    RATE_LIMIT_DOCUMENT_LINK_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.document_link.limit),
    RATE_LIMIT_DOCUMENT_LINK_CODE_REQUEST_PER_MINUTE: perMinute(
      DEFAULT_RATE_LIMITS.document_link_code_request.limit,
    ),
    RATE_LIMIT_DOCUMENT_LINK_CODE_VERIFY_PER_MINUTE: perMinute(
      DEFAULT_RATE_LIMITS.document_link_code_verify.limit,
    ),
    RATE_LIMIT_RECOVERY_DEBTOR_LINK_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.recovery_debtor_link.limit),
    RATE_LIMIT_RECOVERY_DEBTOR_CODE_REQUEST_PER_MINUTE: perMinute(
      DEFAULT_RATE_LIMITS.recovery_debtor_code_request.limit,
    ),
    RATE_LIMIT_RECOVERY_DEBTOR_CODE_VERIFY_PER_MINUTE: perMinute(
      DEFAULT_RATE_LIMITS.recovery_debtor_code_verify.limit,
    ),
    RATE_LIMIT_RECOVERY_DEBTOR_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.recovery_debtor.limit),
    RATE_LIMIT_RECOVERY_DEBTOR_PAYMENT_PER_MINUTE: perMinute(
      DEFAULT_RATE_LIMITS.recovery_debtor_payment.limit,
    ),
    RATE_LIMIT_RECOVERY_DEBTOR_UPLOAD_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.recovery_debtor_upload.limit),
    RATE_LIMIT_RECOVERY_IMPORT_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.recovery_import.limit),
    RATE_LIMIT_RECOVERY_FILING_PER_MINUTE: perMinute(DEFAULT_RATE_LIMITS.recovery_filing.limit),
    // Fiche client
    /**
     * Délai accordé à chaque bloc d'activité de la fiche client, tous ses appels compris. Passé ce
     * délai, le bloc est rendu « unavailable » et la fiche s'affiche quand même.
     */
    CUSTOMER_FILE_BLOCK_TIMEOUT_MS: z.coerce.number().int().positive().max(30_000).default(4000),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production') return;
    const fail = (path: keyof typeof cfg, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (!cfg.REDIS_URL) {
      fail('REDIS_URL', 'Obligatoire en production : limites d’appels communes aux répliques de la gateway.');
    }
    if (cfg.INTERNAL_HTTP_PORT === cfg.HTTP_PORT) {
      fail('INTERNAL_HTTP_PORT', 'Doit différer de HTTP_PORT : santé et métriques ne sont jamais publiques.');
    }
    if (!cfg.IDENTITY_JWKS_URL) {
      fail('IDENTITY_JWKS_URL', 'Obligatoire en production : vérification des jetons d’accès.');
    }
    if (!cfg.IDENTITY_TOKEN_URL || !cfg.SERVICE_CLIENT_SECRET) {
      fail(
        'SERVICE_CLIENT_SECRET',
        'IDENTITY_TOKEN_URL et SERVICE_CLIENT_SECRET sont obligatoires en production : appels authentifiés (ADR-022).',
      );
    }
    if (!cfg.TRUST_PROXY) {
      fail('TRUST_PROXY', 'Obligatoire en production : sans lui, l’adresse IP du client est fausse.');
    }
    if (cfg.REFRESH_COOKIE_INSECURE) {
      fail(
        'REFRESH_COOKIE_INSECURE',
        'Interdit en production : le cookie de renouvellement doit être Secure.',
      );
    }
    if (cfg.CORS_WEB_ORIGINS.length === 0 || cfg.CORS_BACKOFFICE_ORIGINS.length === 0) {
      fail('CORS_WEB_ORIGINS', 'Les origines des sites et du back-office sont obligatoires en production.');
    }
    for (const origin of [...cfg.CORS_WEB_ORIGINS, ...cfg.CORS_BACKOFFICE_ORIGINS]) {
      if (!origin.startsWith('https://'))
        fail('CORS_WEB_ORIGINS', `Origine non HTTPS en production : ${origin}`);
    }
  })
  // Adresses gRPC des services appelés : jamais localhost en production (ADR-051).
  .superRefine(requireGrpcAddressesInProduction);

export type GatewayConfig = z.infer<typeof configSchema>;

/** Adresse JWKS par défaut en développement : identity lancé en local (port HTTP 3101). */
export const DEV_IDENTITY_JWKS_URL = 'http://localhost:3101/.well-known/jwks.json';

export function clientOriginsFrom(config: GatewayConfig): ClientOrigins {
  return { web: config.CORS_WEB_ORIGINS, backoffice: config.CORS_BACKOFFICE_ORIGINS };
}

export function rateLimitsFrom(config: GatewayConfig): RateLimitTable {
  return {
    public: { ...DEFAULT_RATE_LIMITS.public, limit: config.RATE_LIMIT_PUBLIC_PER_MINUTE },
    authenticated: {
      ...DEFAULT_RATE_LIMITS.authenticated,
      limit: config.RATE_LIMIT_AUTHENTICATED_PER_MINUTE,
    },
    otp_request: { ...DEFAULT_RATE_LIMITS.otp_request, limit: config.RATE_LIMIT_OTP_REQUEST_PER_MINUTE },
    otp_verify: { ...DEFAULT_RATE_LIMITS.otp_verify, limit: config.RATE_LIMIT_OTP_VERIFY_PER_MINUTE },
    mfa_verify: { ...DEFAULT_RATE_LIMITS.mfa_verify, limit: config.RATE_LIMIT_MFA_VERIFY_PER_MINUTE },
    refresh: { ...DEFAULT_RATE_LIMITS.refresh, limit: config.RATE_LIMIT_REFRESH_PER_MINUTE },
    cleaning_simulation: {
      ...DEFAULT_RATE_LIMITS.cleaning_simulation,
      limit: config.RATE_LIMIT_CLEANING_SIMULATION_PER_MINUTE,
    },
    cleaning_geocoding: {
      ...DEFAULT_RATE_LIMITS.cleaning_geocoding,
      limit: config.RATE_LIMIT_CLEANING_GEOCODING_PER_MINUTE,
    },
    email_code_request: {
      ...DEFAULT_RATE_LIMITS.email_code_request,
      limit: config.RATE_LIMIT_EMAIL_CODE_REQUEST_PER_MINUTE,
    },
    email_code_verify: {
      ...DEFAULT_RATE_LIMITS.email_code_verify,
      limit: config.RATE_LIMIT_EMAIL_CODE_VERIFY_PER_MINUTE,
    },
    account_lookup: {
      ...DEFAULT_RATE_LIMITS.account_lookup,
      limit: config.RATE_LIMIT_ACCOUNT_LOOKUP_PER_MINUTE,
    },
    payment_create: {
      ...DEFAULT_RATE_LIMITS.payment_create,
      limit: config.RATE_LIMIT_PAYMENT_CREATE_PER_MINUTE,
    },
    payment_webhook: {
      ...DEFAULT_RATE_LIMITS.payment_webhook,
      limit: config.RATE_LIMIT_PAYMENT_WEBHOOK_PER_MINUTE,
    },
    payment_link_read: {
      ...DEFAULT_RATE_LIMITS.payment_link_read,
      limit: config.RATE_LIMIT_PAYMENT_LINK_READ_PER_MINUTE,
    },
    payment_link_pay: {
      ...DEFAULT_RATE_LIMITS.payment_link_pay,
      limit: config.RATE_LIMIT_PAYMENT_LINK_PAY_PER_MINUTE,
    },
    file_upload: { ...DEFAULT_RATE_LIMITS.file_upload, limit: config.RATE_LIMIT_FILE_UPLOAD_PER_MINUTE },
    document_code_request: {
      ...DEFAULT_RATE_LIMITS.document_code_request,
      limit: config.RATE_LIMIT_DOCUMENT_CODE_REQUEST_PER_MINUTE,
    },
    document_code_verify: {
      ...DEFAULT_RATE_LIMITS.document_code_verify,
      limit: config.RATE_LIMIT_DOCUMENT_CODE_VERIFY_PER_MINUTE,
    },
    document_link: {
      ...DEFAULT_RATE_LIMITS.document_link,
      limit: config.RATE_LIMIT_DOCUMENT_LINK_PER_MINUTE,
    },
    document_link_code_request: {
      ...DEFAULT_RATE_LIMITS.document_link_code_request,
      limit: config.RATE_LIMIT_DOCUMENT_LINK_CODE_REQUEST_PER_MINUTE,
    },
    document_link_code_verify: {
      ...DEFAULT_RATE_LIMITS.document_link_code_verify,
      limit: config.RATE_LIMIT_DOCUMENT_LINK_CODE_VERIFY_PER_MINUTE,
    },
    recovery_debtor_link: {
      ...DEFAULT_RATE_LIMITS.recovery_debtor_link,
      limit: config.RATE_LIMIT_RECOVERY_DEBTOR_LINK_PER_MINUTE,
    },
    recovery_debtor_code_request: {
      ...DEFAULT_RATE_LIMITS.recovery_debtor_code_request,
      limit: config.RATE_LIMIT_RECOVERY_DEBTOR_CODE_REQUEST_PER_MINUTE,
    },
    recovery_debtor_code_verify: {
      ...DEFAULT_RATE_LIMITS.recovery_debtor_code_verify,
      limit: config.RATE_LIMIT_RECOVERY_DEBTOR_CODE_VERIFY_PER_MINUTE,
    },
    recovery_debtor: {
      ...DEFAULT_RATE_LIMITS.recovery_debtor,
      limit: config.RATE_LIMIT_RECOVERY_DEBTOR_PER_MINUTE,
    },
    recovery_debtor_payment: {
      ...DEFAULT_RATE_LIMITS.recovery_debtor_payment,
      limit: config.RATE_LIMIT_RECOVERY_DEBTOR_PAYMENT_PER_MINUTE,
    },
    recovery_debtor_upload: {
      ...DEFAULT_RATE_LIMITS.recovery_debtor_upload,
      limit: config.RATE_LIMIT_RECOVERY_DEBTOR_UPLOAD_PER_MINUTE,
    },
    recovery_import: {
      ...DEFAULT_RATE_LIMITS.recovery_import,
      limit: config.RATE_LIMIT_RECOVERY_IMPORT_PER_MINUTE,
    },
    recovery_filing: {
      ...DEFAULT_RATE_LIMITS.recovery_filing,
      limit: config.RATE_LIMIT_RECOVERY_FILING_PER_MINUTE,
    },
  };
}

export function authenticatedIpLimitFrom(config: GatewayConfig): { limit: number; windowSeconds: number } {
  return { ...DEFAULT_AUTHENTICATED_IP_LIMIT, limit: config.RATE_LIMIT_AUTHENTICATED_IP_PER_MINUTE };
}

/** Valeur du réglage « trust proxy » d'Express : un nombre de sauts, ou une liste. */
export function trustProxyFrom(config: GatewayConfig): number | string {
  const raw = config.TRUST_PROXY?.trim() || 'loopback';
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}
