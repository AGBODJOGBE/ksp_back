/** Catégories de limites d'appels (extension x-ksp-rate-limits du contrat OpenAPI). */
export type RateLimitCategory =
  | 'public'
  | 'authenticated'
  | 'otp_request'
  | 'otp_verify'
  | 'mfa_verify'
  | 'refresh'
  | 'cleaning_simulation'
  | 'cleaning_geocoding'
  | 'email_code_request'
  | 'email_code_verify'
  | 'account_lookup'
  | 'payment_create'
  | 'payment_webhook'
  | 'payment_link_read'
  | 'payment_link_pay'
  | 'file_upload'
  | 'document_code_request'
  | 'document_code_verify'
  | 'document_link'
  | 'document_link_code_request'
  | 'document_link_code_verify'
  | 'recovery_debtor_link'
  | 'recovery_debtor_code_request'
  | 'recovery_debtor_code_verify'
  | 'recovery_debtor'
  | 'recovery_debtor_payment'
  | 'recovery_debtor_upload'
  | 'recovery_import'
  | 'recovery_filing';

export interface RateLimitRule {
  limit: number;
  windowSeconds: number;
  /** Compteur par adresse IP ou par utilisateur connecté. */
  key: 'ip' | 'user';
}

export type RateLimitTable = Record<RateLimitCategory, RateLimitRule>;

/** Valeurs proposées par le cahier des charges Gateway (partie 4), réglables par configuration. */
export const DEFAULT_RATE_LIMITS: RateLimitTable = {
  public: { limit: 60, windowSeconds: 60, key: 'ip' },
  authenticated: { limit: 300, windowSeconds: 60, key: 'user' },
  otp_request: { limit: 5, windowSeconds: 60, key: 'ip' },
  otp_verify: { limit: 10, windowSeconds: 60, key: 'ip' },
  /** identity limite aussi les essais par jeton de double authentification (5). */
  mfa_verify: { limit: 10, windowSeconds: 60, key: 'ip' },
  refresh: { limit: 60, windowSeconds: 60, key: 'ip' },
  // Simulateur public et aperçu des dates du Nettoyage (cahier des charges Nettoyage v2, partie 5).
  cleaning_simulation: { limit: 30, windowSeconds: 60, key: 'ip' },
  // Enregistrement d'un lieu du Nettoyage (R-ZN-01) : chaque appel interroge geo (Google en secours).
  cleaning_geocoding: { limit: 10, windowSeconds: 60, key: 'user' },
  // Code de confirmation de l'e-mail du profil : identity limite aussi par adresse et par compte.
  email_code_request: { limit: 3, windowSeconds: 60, key: 'user' },
  email_code_verify: { limit: 10, windowSeconds: 60, key: 'user' },
  // Recherche de compte par téléphone au back-office (ADR-029) : freine l'énumération des numéros.
  account_lookup: { limit: 20, windowSeconds: 60, key: 'user' },
  // Création d'un paiement en ligne (ADR-031) : chaque création peut appeler le prestataire.
  payment_create: { limit: 10, windowSeconds: 60, key: 'user' },
  // Notifications du prestataire de paiement (route publique, signature vérifiée par payment).
  payment_webhook: { limit: 120, windowSeconds: 60, key: 'ip' },
  // Page publique d'un lien de paiement (ADR-040) : sans compte, freine l'essai de jetons.
  payment_link_read: { limit: 30, windowSeconds: 60, key: 'ip' },
  // Paiement par lien : chaque essai peut appeler le prestataire ; payment limite aussi par lien.
  payment_link_pay: { limit: 5, windowSeconds: 60, key: 'ip' },
  // Déclaration d'un envoi de fichier (ADR-038) : file limite aussi les envois en attente et le volume.
  file_upload: { limit: 30, windowSeconds: 60, key: 'user' },
  // Signature d'un document (ADR-044) : document limite aussi les codes (un par minute, 5 par heure)
  // et les essais (5 par code). Signataire connecté : par utilisateur ; lien sans compte : par IP.
  document_code_request: { limit: 3, windowSeconds: 60, key: 'user' },
  document_code_verify: { limit: 10, windowSeconds: 60, key: 'user' },
  document_link: { limit: 30, windowSeconds: 60, key: 'ip' },
  document_link_code_request: { limit: 3, windowSeconds: 60, key: 'ip' },
  document_link_code_verify: { limit: 10, windowSeconds: 60, key: 'ip' },
  // Recouvrement (ADR-060, ADR-061) : débiteur sans compte, import de factures.
  recovery_debtor_link: { limit: 30, windowSeconds: 60, key: 'ip' },
  recovery_debtor_code_request: { limit: 3, windowSeconds: 60, key: 'ip' },
  recovery_debtor_code_verify: { limit: 10, windowSeconds: 60, key: 'ip' },
  recovery_debtor: { limit: 60, windowSeconds: 60, key: 'ip' },
  recovery_debtor_payment: { limit: 5, windowSeconds: 60, key: 'ip' },
  recovery_debtor_upload: { limit: 10, windowSeconds: 60, key: 'ip' },
  recovery_import: { limit: 5, windowSeconds: 60, key: 'user' },
  // Dépôt groupé (ADR-060) : chaque envoi crée jusqu'à 50 dossiers et rattache leurs pièces.
  recovery_filing: { limit: 5, windowSeconds: 60, key: 'user' },
};

/** Clé du compteur : une catégorie ne partage jamais ses compteurs avec une autre. */
export function rateLimitKey(
  category: RateLimitCategory,
  rule: RateLimitRule,
  subject: { ip: string; userId?: string },
): string | null {
  if (rule.key === 'user') return subject.userId ? `${category}:user:${subject.userId}` : null;
  return `${category}:ip:${subject.ip}`;
}

/**
 * Limite par adresse IP de toute route connectée, appliquée avant la vérification du jeton
 * (ADR-051) : une rafale de jetons forgés ne coûte pas une vérification de signature chacun.
 * Large, car beaucoup de clients partagent une adresse (réseaux mobiles), et réglable.
 */
export const DEFAULT_AUTHENTICATED_IP_LIMIT = { limit: 1200, windowSeconds: 60 } as const;

export function authenticatedIpKey(ip: string): string {
  return `authenticated_ip:ip:${ip}`;
}
