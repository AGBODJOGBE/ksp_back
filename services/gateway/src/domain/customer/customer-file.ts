import { type CallerPermissions, holdsPermission } from '../access/access-policy';

/**
 * Fiche client du back-office : l'identité d'un client (identity), puis un bloc par activité, lu
 * dans le service de l'activité au moment de l'appel. Chaque activité reste séparée : un bloc par
 * activité, jamais de liste mélangée.
 */

/** Titulaire de la fiche : une personne (compte) ou une organisation. */
export interface CustomerHolder {
  type: 'user' | 'organization';
  id: string;
}

/** Permission des trois routes : rechercher un client et lire sa fiche (identité, organisations). */
export const CUSTOMER_FILE_PERMISSION = 'identity.customer.read';

export const CUSTOMER_BLOCKS = ['wallet', 'cleaning', 'recovery', 'billing'] as const;
export type CustomerBlock = (typeof CUSTOMER_BLOCKS)[number];

/**
 * Droit de chaque bloc d'activité (permissions déclarées par identity dans son catalogue, R-RB-01).
 * Seule table à changer si un service déclare un jour sa propre permission de lecture d'un client
 * (par exemple wallet pour le portefeuille d'un titulaire). Le service du bloc revérifie toujours
 * ses propres droits : son refus rend aussi le bloc « forbidden ».
 */
export const CUSTOMER_BLOCK_PERMISSIONS: Readonly<Record<CustomerBlock, string>> = {
  wallet: 'identity.customer.read_wallet',
  cleaning: 'identity.customer.read_cleaning',
  recovery: 'identity.customer.read_recovery',
  billing: 'identity.customer.read_billing',
};

/** L'appelant a-t-il le droit de ce bloc (partout, ou dans au moins une commune) ? */
export function canReadBlock(permissions: CallerPermissions | undefined, block: CustomerBlock): boolean {
  return holdsPermission(permissions, CUSTOMER_BLOCK_PERMISSIONS[block]);
}

/** Route GET existante d'une liste ou d'une fiche détaillée, avec le filtre du client (« voir tout »). */
export interface CustomerBlockLink {
  name: string;
  path: string;
  query: Record<string, string>;
}

/** Filtre des listes du Nettoyage, des factures et des paiements : le compte, ou l'organisation. */
export function customerFilter(holder: CustomerHolder): { customerId: string } | { organizationId: string } {
  return holder.type === 'user' ? { customerId: holder.id } : { organizationId: holder.id };
}

const link = (name: string, path: string, query: Record<string, string> = {}): CustomerBlockLink => ({
  name,
  path,
  query,
});

/** Liens « voir tout » d'un bloc : les routes du back-office qui existent déjà, filtrées sur le client. */
export function blockLinks(block: CustomerBlock, holder: CustomerHolder): CustomerBlockLink[] {
  const filter = customerFilter(holder);
  switch (block) {
    case 'wallet': {
      const wallet = `/api/v1/admin/wallet/holders/${holder.type}/${holder.id}`;
      const holderFilter = { holderType: holder.type, holderId: holder.id };
      return [
        link('wallet', wallet),
        link('statement', `${wallet}/statement`),
        link('withdrawals', '/api/v1/admin/wallet/withdrawals', holderFilter),
        link('payouts', '/api/v1/admin/wallet/payouts', holderFilter),
      ];
    }
    case 'cleaning':
      return [
        link('requests', '/api/v1/admin/cleaning/requests', filter),
        link('programs', '/api/v1/admin/cleaning/programs', filter),
        link('claims', '/api/v1/admin/cleaning/claims', filter),
      ];
    case 'recovery':
      return [
        link('cases', '/api/v1/admin/recovery/cases', { creditorId: holder.id }),
        link('commissionInvoices', '/api/v1/admin/billing/commission-invoices', { creditorId: holder.id }),
      ];
    case 'billing':
      return [
        link('invoices', '/api/v1/admin/billing/invoices', filter),
        link('payments', '/api/v1/admin/payment/payments', filter),
      ];
  }
}

/** Fiche d'une personne ou d'une organisation, pour les liens de l'identité. */
export function customerFilePath(holder: CustomerHolder): string {
  return holder.type === 'user'
    ? `/api/v1/admin/customers/${holder.id}`
    : `/api/v1/admin/customers/organizations/${holder.id}`;
}

export interface Money {
  amount: number;
  currency: 'XOF';
}

export const xof = (amount: number): Money => ({ amount, currency: 'XOF' });

/** Montant entier en FCFA d'un champ `{ amount, currency }` ; null s'il est absent ou mal formé. */
export function amountOf(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const amount = (value as { amount?: unknown }).amount;
  return typeof amount === 'number' && Number.isSafeInteger(amount) ? amount : null;
}

/**
 * Somme des montants lus sur une page. Null dès qu'un montant manque : le service ne montre pas les
 * montants à l'appelant (Nettoyage sans `cleaning.amounts.read`), une somme partielle serait fausse.
 */
export function sumAmounts(values: readonly unknown[]): Money | null {
  let total = 0;
  for (const value of values) {
    const amount = amountOf(value);
    if (amount === null) return null;
    total += amount;
  }
  return xof(total);
}
