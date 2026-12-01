import { type AccountQuery, parseAccountQuery } from '../role/role-administration';

/**
 * Fiche client du back-office : un client est une personne (compte sans rôle actif du back-office)
 * ou une organisation. Identity ne rend que l'identité ; les blocs d'activité de la fiche sont lus
 * par la gateway dans chaque service.
 */
export type CustomerKind = 'person' | 'organization';

/** Rechercher un client et lire sa fiche : coordonnées masquées. */
export const CUSTOMER_READ = 'identity.customer.read';
/** Lire le téléphone et l'e-mail en entier (finance, direction). */
export const CUSTOMER_READ_CONTACT = 'identity.customer.read_contact';

export const CUSTOMER_QUERY_MIN_LENGTH = 2;
export const CUSTOMER_QUERY_MAX_LENGTH = 100;
export const IFU_LENGTH = 13;

/** Recherche d'une personne : numéro complet ou mots du nom (jamais la liste du personnel). */
export type PersonQuery = Exclude<AccountQuery, { kind: 'staff' }>;

/** Lit la recherche d'une personne ; null si elle est vide, trop courte ou trop longue. */
export function parsePersonQuery(value: string): PersonQuery | null {
  const query = parseAccountQuery(value);
  return query && query.kind !== 'staff' ? query : null;
}

/** Recherche d'une organisation : début de l'IFU (13 chiffres : l'IFU entier) ou raison sociale. */
export type OrganizationQuery = { kind: 'ifu'; digits: string } | { kind: 'name'; text: string };

/** Lit la recherche d'une organisation ; null si elle est trop courte ou trop longue. */
export function parseOrganizationQuery(value: string): OrganizationQuery | null {
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length < CUSTOMER_QUERY_MIN_LENGTH || text.length > CUSTOMER_QUERY_MAX_LENGTH) return null;
  // Un IFU se saisit souvent par groupes de chiffres : les espaces sont ignorés.
  const digits = text.replace(/ /g, '');
  if (/^\d+$/.test(digits)) {
    return digits.length >= CUSTOMER_QUERY_MIN_LENGTH && digits.length <= IFU_LENGTH
      ? { kind: 'ifu', digits }
      : null;
  }
  // Jokers de LIKE retirés : une raison sociale est cherchée telle quelle.
  const name = text.replace(/[%_\\]/g, '').trim();
  return name.length >= CUSTOMER_QUERY_MIN_LENGTH ? { kind: 'name', text: name } : null;
}

/** Prénom et nom affichés ; null tant que le profil n'est pas complété. */
export function displayName(firstName: string | null, lastName: string | null): string | null {
  const name = [firstName, lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(' ');
  return name || null;
}
