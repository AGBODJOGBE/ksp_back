import { localDay, localInstant } from '../../domain/calendar';
import { amountDue } from '../cases/case-rules';
import { type PayableSettlement, type SettlementTerms } from '../debtor-space/settlement-terms';
import { type AmicableDeps, type AmicableStore } from './amicable.ports';

/** Remise encore payable par lien : proposée au débiteur, ou acceptée par le créancier. */
const PAYABLE = new Set(['proposed', 'accepted']);

/**
 * Dernière remise exécutée d'un dossier (une seule clôt le dossier) : solde abandonné, lu par
 * l'attestation de solde (R-DB-03).
 */
export async function executedSettlement(
  amicable: Pick<AmicableStore, 'settlements'>,
  caseId: string,
): Promise<{ id: string; waived: number } | null> {
  const executed = (await amicable.settlements(caseId))
    .filter((settlement) => settlement.status === 'executed')
    .sort((a, b) => (b.answeredAt ?? b.createdAt).getTime() - (a.answeredAt ?? a.createdAt).getTime());
  const last = executed[0];
  return last ? { id: last.id, waived: last.waived } : null;
}

/**
 * Remises de la procédure amiable (R4) branchées sur le paiement du débiteur (R3, R-PR-05) : une
 * remise payable ouvre un lien du montant à payer tout de suite ; payée, elle est exécutée et le
 * dossier est clos « accord transactionnel exécuté », le reste étant abandonné.
 */
export class AmicableSettlementTerms implements SettlementTerms {
  constructor(private readonly deps: Omit<AmicableDeps, 'escalations'>) {}

  async payable(input: {
    caseId: string;
    settlementId: string;
    at: Date;
  }): Promise<PayableSettlement | null> {
    const settlement = await this.deps.amicable.settlement(input.settlementId);
    if (!settlement || settlement.caseId !== input.caseId || !PAYABLE.has(settlement.status)) return null;
    if (settlement.validUntil < localDay(input.at)) return null;
    // Dû changé depuis la proposition (paiement reçu, montant corrigé) : l'offre ne vaut plus, le
    // chargé en propose une nouvelle sur le dû du moment.
    const record = await this.deps.cases.find(input.caseId);
    if (!record || amountDue(record) !== settlement.payNow + settlement.waived) return null;
    return {
      id: settlement.id,
      caseId: settlement.caseId,
      payNow: settlement.payNow,
      // Valable jusqu'à la fin du jour indiqué, heure du Bénin.
      validUntil: localInstant(settlement.validUntil, 23, 59),
    };
  }

  executed(input: { caseId: string }): Promise<{ id: string; waived: number } | null> {
    return executedSettlement(this.deps.amicable, input.caseId);
  }

  /**
   * Rien à faire : la remise est exécutée par l'encaissement qui la paie, dans sa transaction (reste
   * abandonné, dossier clos, minimum de commission complété ; revue de l'argent du 2026-12-02).
   */
  async paid(): Promise<void> {}
}
