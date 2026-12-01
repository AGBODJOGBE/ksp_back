import { type Json } from '../common/api.ports';

/** Recherche d'un client : personne (par défaut) ou organisation. */
export interface CustomerSearch {
  query: string;
  kind?: 'person' | 'organization' | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

/** Une organisation dont la personne est membre (CustomerMembership du contrat). */
export interface CustomerMembership extends Json {
  organizationId: string;
}

/** Identité d'une personne (CustomerIdentity du contrat). */
export interface CustomerIdentity extends Json {
  userId: string;
  organizations: CustomerMembership[];
}

/** Organisation et membres (CustomerOrganization du contrat). */
export interface CustomerOrganization extends Json {
  organizationId: string;
  members: (Json & { userId: string })[];
}

/**
 * Vue de la gateway sur la fiche client d'identity (CustomerAdminService), indépendante de gRPC.
 * L'utilisateur voyage dans le contexte de la requête ; identity revérifie ses droits et masque
 * lui-même les coordonnées.
 */
export interface CustomersApi {
  search(input: CustomerSearch): Promise<Json>;
  /** IDENTITY_USER_NOT_FOUND : compte inconnu, supprimé ou du personnel. */
  getPerson(userId: string): Promise<CustomerIdentity>;
  /** IDENTITY_ORGANIZATION_NOT_FOUND. */
  getOrganization(organizationId: string): Promise<CustomerOrganization>;
}
