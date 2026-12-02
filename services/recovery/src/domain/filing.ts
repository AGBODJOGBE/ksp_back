/**
 * Dépôt groupé (ADR-060, complément du 2026-12-01) : plusieurs dossiers saisis ensemble par un
 * créancier, un par débiteur et par dette, reliés par le dépôt. Le mandat est signé une seule fois
 * pour tous ses dossiers et un seul débit du portefeuille prépayé paie la somme de leurs frais ;
 * chaque dossier garde sa propre tarification figée et vit ensuite sa vie (examen, procédure,
 * clôture, remboursement de ses frais s'il est refusé).
 *
 * Pièces et créances : chaque créance est prouvée par au moins une pièce du même dossier, une même
 * pièce pouvant servir à plusieurs créances.
 */

/** Dossiers au plus par dépôt (saisie groupée, et découpage de la confirmation d'un import). */
export const MAX_FILING_CASES = 50;

/**
 * État d'un dépôt, déduit de son mandat et de son paiement : mandat à préparer (ou à refaire après la
 * modification d'un dossier), en attente de signature, frais à payer, envoyé.
 */
export type FilingStatus = 'draft' | 'pending_signature' | 'awaiting_fee' | 'submitted';

export interface FilingStateInput {
  mandate: { documentId: string; signedAt: Date | null } | null;
  paidAt: Date | null;
  /** Mandat en cours de chaque dossier du dépôt (null : aucun). */
  caseMandates: readonly (string | null)[];
}

/**
 * Le mandat groupé ne vaut que s'il décrit encore tous les dossiers : un dossier modifié après sa
 * préparation n'y renvoie plus, et le dépôt redevient « mandat à préparer ».
 */
export function filingStatus(input: FilingStateInput): FilingStatus {
  if (input.paidAt) return 'submitted';
  const mandate = input.mandate;
  if (!mandate) return 'draft';
  if (mandate.signedAt) return 'awaiting_fee';
  const current =
    input.caseMandates.length > 0 && input.caseMandates.every((id) => id === mandate.documentId);
  return current ? 'pending_signature' : 'draft';
}

/** Total des frais du dépôt : somme des frais de chaque dossier, chacun calculé par sa règle. */
export function filingFeeTotal(fees: readonly number[]): number {
  return fees.reduce((sum, fee) => sum + fee, 0);
}

/** Numéro lisible du dépôt : DG suivi de la séquence sur six chiffres au moins. */
export const filingNumber = (sequence: number) => `DG-${String(sequence).padStart(6, '0')}`;

/**
 * Découpe une liste (dossiers d'un import, dans l'ordre des lignes) en dépôts de `size` au plus.
 */
export function chunk<T>(items: readonly T[], size = MAX_FILING_CASES): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}

/** Créance et pièces qui la prouvent (fichiers). */
export interface ClaimEvidence {
  reference: string;
  evidenceFileIds: readonly string[];
}

/** Références des créances sans aucune pièce : le mandat les refuse. */
export function claimsWithoutEvidence(
  claims: readonly ClaimEvidence[],
  evidenceFileIds: ReadonlySet<string>,
): string[] {
  return claims
    .filter((claim) => !claim.evidenceFileIds.some((fileId) => evidenceFileIds.has(fileId)))
    .map((claim) => claim.reference);
}
