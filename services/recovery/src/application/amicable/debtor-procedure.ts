import { localDay } from '../../domain/calendar';
import { type PlanStatus } from '../../domain/payment-plan';
import { type DebtorCaseView, type DebtorScope } from '../debtor-space/debtor-space.use-cases';
import { type AmicableDeps, type PlanRecord, type SettlementRecord } from './amicable.ports';
import { signerOf } from './amicable-rules';
import { executedSettlement } from './settlement-terms';

/** Échéancier en cours, montré d'abord : en cours d'accord (proposé, soumis au créancier) ou signé. */
const CURRENT_PLAN: ReadonlySet<PlanStatus> = new Set(['proposed', 'pending_creditor', 'signed']);
/** Remise offerte au débiteur : proposée dans le barème, ou acceptée par le créancier. */
const OFFERED_SETTLEMENT = new Set(['proposed', 'accepted']);

const newestFirst = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }) =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);

/**
 * Échéancier terminé encore utile au débiteur : soldé, rompu, ou sa proposition refusée par le chargé
 * avec un motif. Un échéancier remplacé (renégocié, contre-proposé, refusé sans motif) ne l'est plus.
 */
const usefulPast = (plan: PlanRecord) =>
  plan.status === 'completed' ||
  plan.status === 'defaulted' ||
  (plan.status === 'rejected' && plan.rejectionReason !== null);

/** Situation du débiteur complétée de la procédure amiable (lot R4). */
export interface DebtorProcedureView extends DebtorCaseView {
  plan: PlanRecord | null;
  settlementOffer: SettlementRecord | null;
}

/**
 * Situation du débiteur (GetDebtorCase) complétée de la procédure amiable, pour lui seul (R-DB-01) :
 * - son échéancier : celui en cours (proposé, « en attente de validation » par le chargé, à signer,
 *   soumis au créancier, signé avec ses échéances et leur état), sinon le plus récent encore utile
 *   (soldé, rompu, ou sa proposition refusée avec le motif du chargé) ; seulement ceux dont il est le
 *   débiteur concerné (auteur, signataire, destinataire d'une contre-proposition) ;
 * - la remise qui lui est offerte (proposée, ou acceptée par le créancier) encore valable aujourd'hui,
 *   sur un dossier en cours ;
 * - le montant abandonné par une remise exécutée (`amounts.waived`), retiré du reste dû.
 */
export class AddDebtorProcedureUseCase {
  constructor(private readonly deps: Pick<AmicableDeps, 'amicable' | 'cases' | 'clock'>) {}

  async execute(view: DebtorCaseView, scope: DebtorScope): Promise<DebtorProcedureView> {
    const record = await this.deps.cases.find(scope.caseId);
    if (!record) return { ...view, plan: null, settlementOffer: null };
    const [plans, settlements, executed] = await Promise.all([
      this.deps.amicable.plans(record.id),
      this.deps.amicable.settlements(record.id),
      executedSettlement(this.deps.amicable, record.id),
    ]);
    const mine = plans.filter((plan) => signerOf(record, plan).id === scope.debtorId).sort(newestFirst);
    const plan =
      mine.find((candidate) => CURRENT_PLAN.has(candidate.status)) ?? mine.find(usefulPast) ?? null;
    const today = localDay(this.deps.clock.now());
    const open = record.status === 'active' || record.status === 'suspended';
    const settlementOffer = open
      ? ([...settlements]
          .sort(newestFirst)
          .find((offer) => OFFERED_SETTLEMENT.has(offer.status) && offer.validUntil >= today) ?? null)
      : null;
    const waived = executed?.waived ?? 0;
    return {
      ...view,
      amounts: { ...view.amounts, waived, due: Math.max(0, view.amounts.due - waived) },
      plan,
      settlementOffer,
    };
  }
}
