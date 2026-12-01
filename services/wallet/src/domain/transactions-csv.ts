import { type Activity, type Category } from './classification';
import { type LedgerTransaction } from './ledger';

/**
 * Export CSV des transactions pour la finance (ADR-065) : séparateur point-virgule, fins de ligne
 * CRLF, UTF-8 avec marque d'ordre des octets (lu tel quel par un tableur), montants entiers en FCFA.
 * Colonnes stables : une colonne ne change ni de nom ni de place, une nouvelle s'ajoute à la fin.
 */
export const CSV_COLUMNS = [
  'date',
  'transaction',
  'sorte',
  'activite',
  'poste',
  'montant',
  'brut',
  'commission',
  'produit_ksp',
  'titulaire_type',
  'titulaire',
  'objet_type',
  'objet',
  'objet_part',
  'appelant',
  'reference',
  'libelle',
  'annule',
  'auteur',
] as const;

export const CSV_SEPARATOR = ';';
export const CSV_EOL = '\r\n';
export const CSV_BOM = '\uFEFF';

/** Une transaction telle que la finance la lit : classée, avec ce qu'elle a rapporté à KSP. */
export type ExportedTransaction = Omit<LedgerTransaction, 'entries'> & {
  activity: Activity;
  category: Category;
  /** Effet sur les comptes de produit de KSP, signé. */
  platformRevenue: number;
};

/**
 * Champ de texte : précédé d'une apostrophe s'il commence comme une formule de tableur (`=`, `+`,
 * `-`, `@`, tabulation, retour chariot), entre guillemets s'il contient le séparateur, un guillemet
 * ou un saut de ligne.
 */
export function csvText(value: string | null): string {
  if (value === null || value === '') return '';
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[;"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Montant entier en FCFA, sans séparateur de milliers ; vide s'il est absent. */
const csvAmount = (value: number | null): string => (value === null ? '' : String(value));

export function csvHeader(): string {
  return CSV_COLUMNS.join(CSV_SEPARATOR) + CSV_EOL;
}

export function csvLine(row: ExportedTransaction): string {
  const fields: Record<(typeof CSV_COLUMNS)[number], string> = {
    date: row.createdAt.toISOString(),
    transaction: row.id,
    sorte: row.kind,
    activite: row.activity,
    poste: row.category,
    montant: csvAmount(row.amount),
    brut: csvAmount(row.grossAmount),
    commission: csvAmount(row.commission),
    produit_ksp: csvAmount(row.platformRevenue),
    titulaire_type: row.holder.type,
    titulaire: row.holder.id,
    objet_type: csvText(row.object?.type ?? null),
    objet: row.object?.id ?? '',
    objet_part: csvText(row.object?.part ?? null),
    appelant: csvText(row.caller),
    reference: csvText(row.reference),
    libelle: csvText(row.description),
    annule: row.reversesTransactionId ?? '',
    auteur: row.actorId ?? '',
  };
  return CSV_COLUMNS.map((column) => fields[column]).join(CSV_SEPARATOR) + CSV_EOL;
}
