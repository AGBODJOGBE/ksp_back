import { type CustomerKind, type OrganizationQuery, type PersonQuery } from '../../domain/customer/customer';
import {
  type Organization,
  type OrganizationStatus,
  type OrgRole,
} from '../../domain/organization/organization';
import { type OrganizationMemberView } from '../organization/organization.ports';
import { type UserStatusName } from '../session/session.ports';

/** Une personne cliente, telle qu'elle est en base (coordonnées complètes). */
export interface CustomerPersonView {
  id: string;
  status: UserStatusName;
  firstName: string | null;
  lastName: string | null;
  phoneE164: string | null;
  email: string | null;
  emailVerifiedAt: Date | null;
  createdAt: Date;
  suspendedAt: Date | null;
  suspensionReason: string | null;
  deletionRequestedAt: Date | null;
  deletionScheduledFor: Date | null;
}

/** Une organisation dont la personne est membre, avec son rôle. */
export interface CustomerMembershipView {
  organizationId: string;
  legalName: string;
  status: OrganizationStatus;
  role: OrgRole;
  joinedAt: Date;
}

export interface CustomerPage<T> {
  items: T[];
  /** Identifiant du dernier élément de la page (UUID v7, ordre décroissant) ; null : dernière page. */
  nextCursor: string | null;
}

/** Lecture d'une fiche avec les coordonnées complètes : qui, quel client, quand. */
export interface CustomerFileRead {
  id: string;
  actorId: string;
  kind: CustomerKind;
  /** Compte ou organisation lue. */
  subjectId: string;
  at: Date;
}

/** Lectures de la fiche client, en base identity. Aucune écriture hors de la trace de lecture. */
export interface CustomerRepository {
  /** Comptes sans rôle actif du back-office, non supprimés, les plus récents d'abord. */
  searchPeople(search: {
    query: PersonQuery;
    limit: number;
    cursor: string | null;
  }): Promise<CustomerPage<CustomerPersonView>>;
  /** Organisations, tous états confondus, les plus récentes d'abord. */
  searchOrganizations(search: {
    query: OrganizationQuery;
    limit: number;
    cursor: string | null;
  }): Promise<CustomerPage<Organization>>;
  /** Null : compte inconnu, supprimé, ou qui porte un rôle actif du back-office. */
  findPerson(userId: string): Promise<CustomerPersonView | null>;
  /** Appartenances actives du compte, les plus récentes d'abord. */
  memberships(userId: string): Promise<CustomerMembershipView[]>;
  findOrganization(organizationId: string): Promise<Organization | null>;
  /** Membres actifs de l'organisation, avec leurs coordonnées. */
  members(organizationId: string): Promise<OrganizationMemberView[]>;
  /** Écrit la trace de lecture dans le journal d'audit, sans donnée personnelle. */
  recordFileRead(read: CustomerFileRead): Promise<void>;
}
