/**
 * Activité et poste d'une transaction du grand livre (ADR-065) : la finance lit ce que chaque activité
 * a rapporté à KSP. Le classement ne touche pas au circuit de l'argent : mêmes comptes, mêmes
 * écritures, mêmes soldes ; il se déduit de ce que la transaction porte déjà (sorte, appelant, objet
 * payé, type du titulaire) et vaut donc pour les transactions déjà écrites comme pour les nouvelles.
 *
 * La base applique la même règle à l'écriture (fonction `ledger_classification`, colonnes calculées
 * `activity` et `category` de `ledger_transactions`) : toute modification d'ici se reporte dans une
 * migration, et un test d'intégration compare les deux sur tous les cas.
 */
export type Activity = 'cleaning' | 'recovery' | 'wallet';
export const ACTIVITIES: readonly Activity[] = ['cleaning', 'recovery', 'wallet'];

export type Category =
  | 'visit_fee'
  | 'session'
  | 'organization_invoice'
  | 'customer_invoice'
  | 'credit'
  | 'commission_deducted'
  | 'commission_invoiced'
  | 'case_fee'
  | 'study_fee'
  | 'provision'
  | 'collection'
  | 'payout'
  | 'top_up'
  | 'withdrawal'
  | 'manual_credit'
  | 'other';

/**
 * Poste d'une ligne de produit seulement : la commission retenue à l'encaissement est la ligne
 * `ksp:commission` d'un encaissement (poste `collection`), jamais le poste d'une transaction.
 */
export const COMMISSION_DEDUCTED: Category = 'commission_deducted';

/** Postes de chaque activité, dans l'ordre de lecture de la finance (liste fermée). */
const CATEGORIES_BY_ACTIVITY: Readonly<Record<Activity, readonly Category[]>> = {
  cleaning: ['visit_fee', 'session', 'organization_invoice', 'customer_invoice', 'credit'],
  recovery: [
    'commission_deducted',
    'commission_invoiced',
    'case_fee',
    'study_fee',
    'credit',
    'provision',
    'collection',
    'payout',
  ],
  wallet: ['top_up', 'withdrawal', 'manual_credit', 'other'],
};

export const CATEGORIES: readonly Category[] = [
  ...new Set(ACTIVITIES.flatMap((activity) => CATEGORIES_BY_ACTIVITY[activity])),
];

/** Postes d'une activité, poste de produit `commission_deducted` compris. */
export function categoriesOf(activity: Activity): readonly Category[] {
  return CATEGORIES_BY_ACTIVITY[activity];
}

/** Postes qu'une transaction de l'activité peut porter. */
export function transactionCategoriesOf(activity: Activity): readonly Category[] {
  return CATEGORIES_BY_ACTIVITY[activity].filter((category) => category !== COMMISSION_DEDUCTED);
}

/** Activités qui ont ce poste (`credit` : Nettoyage et Recouvrement). */
export function activitiesOf(category: Category): readonly Activity[] {
  return ACTIVITIES.filter((activity) => CATEGORIES_BY_ACTIVITY[activity].includes(category));
}

/** Comptes de produit de KSP : services payés depuis un portefeuille, commissions retenues. */
export const REVENUE_ACCOUNTS = ['ksp:service_revenue', 'ksp:commission'] as const;
export type RevenueAccount = (typeof REVENUE_ACCOUNTS)[number];

export function isRevenueAccount(account: string): account is RevenueAccount {
  return (REVENUE_ACCOUNTS as readonly string[]).includes(account);
}

/** Poste d'une ligne de produit : la commission retenue sur `ksp:commission`, sinon celui de la transaction. */
export function revenueCategory(account: RevenueAccount, transactionCategory: Category): Category {
  return account === 'ksp:commission' ? COMMISSION_DEDUCTED : transactionCategory;
}

/** Ce que la règle lit d'une transaction. */
export interface ClassificationInput {
  kind: string;
  caller: string;
  objectType: string | null;
  objectPart: string | null;
  holderType: string;
}

export interface Classification {
  activity: Activity;
  category: Category;
  /** false : cas que la règle ne connaît pas, classé `wallet` / `other` et à signaler. */
  known: boolean;
}

const known = (activity: Activity, category: Category): Classification => ({
  activity,
  category,
  known: true,
});
const UNKNOWN: Classification = { activity: 'wallet', category: 'other', known: false };

const PAYOUT_KINDS = ['payout_hold', 'payout_settlement', 'payout_release'];
const WITHDRAWAL_KINDS = ['withdrawal_hold', 'withdrawal_settlement', 'withdrawal_release'];
const WALLET = 'wallet';

/** Paiement d'un service : le poste vient de l'objet payé. */
function classifyPayment(input: ClassificationInput): Classification {
  const { caller, objectType, objectPart, holderType } = input;
  if (caller === 'cleaning') {
    if (objectType === 'cleaning_request' && objectPart === 'visit_fee')
      return known('cleaning', 'visit_fee');
    if (objectType === 'cleaning_session') return known('cleaning', 'session');
  }
  if (caller === 'billing') {
    if (objectType === 'billing_invoice') {
      return known('cleaning', holderType === 'organization' ? 'organization_invoice' : 'customer_invoice');
    }
    if (objectType === 'billing_commission_invoice') return known('recovery', 'commission_invoiced');
  }
  if (caller === 'recovery') {
    if (objectType === 'recovery_case_fee') return known('recovery', 'case_fee');
    if (objectType === 'recovery_study_fee') return known('recovery', 'study_fee');
    // Argent du créancier, tenu sur `ksp:recovery_provisions` : jamais un produit (ADR-060).
    if (objectType === 'recovery_provision') return known('recovery', 'provision');
  }
  return UNKNOWN;
}

/** Remboursement d'un débit, ou crédit décidé par un service : en moins dans l'activité du service. */
function classifyCredit(input: ClassificationInput): Classification {
  const { kind, caller, objectType } = input;
  if (caller === 'cleaning') return known('cleaning', 'credit');
  if (caller === 'billing') {
    if (objectType === 'billing_invoice') return known('cleaning', 'credit');
    if (objectType === 'billing_commission_invoice') return known('recovery', 'credit');
  }
  if (caller === 'recovery') {
    // La provision rendue repart de `ksp:recovery_provisions` (écriture inverse du débit).
    if (kind === 'refund' && objectType === 'recovery_provision') return known('recovery', 'provision');
    return known('recovery', 'credit');
  }
  // Crédit saisi par la finance (remboursement, geste commercial), sans objet.
  if (kind === 'refund' && caller === WALLET) return known('wallet', 'manual_credit');
  return UNKNOWN;
}

/**
 * Activité et poste d'une transaction. Fonction pure : un cas inconnu n'est jamais refusé, il est
 * classé `wallet` / `other` (`known: false`) pour que l'appelant le signale au journal.
 */
export function classify(input: ClassificationInput): Classification {
  const { kind, caller } = input;
  // Fonds des créanciers (ADR-042) : encaissement et son annulation, écrits par recovery.
  if ((kind === 'collection' || kind === 'reversal') && caller === 'recovery') {
    return known('recovery', 'collection');
  }
  // Reversement au créancier : retenue, solde et restitution, écrits par wallet.
  if (PAYOUT_KINDS.includes(kind) && caller === WALLET) return known('recovery', 'payout');
  if (kind === 'top_up' && caller === WALLET) return known('wallet', 'top_up');
  if (WITHDRAWAL_KINDS.includes(kind) && caller === WALLET) return known('wallet', 'withdrawal');
  if (kind === 'service_payment') return classifyPayment(input);
  if (kind === 'refund' || kind === 'service_credit') return classifyCredit(input);
  return UNKNOWN;
}
