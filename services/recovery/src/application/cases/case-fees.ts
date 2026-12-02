import { AppError } from '@ksp/platform';
import { changeStatus } from '../../domain/case';
import { filingFeeTotal } from '../../domain/filing';
import { type Clock, type FullSettings, type IdGenerator, type WalletGateway } from '../ports';
import { formatXof, unwrap } from '../shared/errors';
import { CaseErrors } from './case-errors';
import { amountDue, computeScore, evidenceEntry } from './case-rules';
import { persist } from './case-writes';
import {
  type CaseChanges,
  type CaseFilingAggregate,
  type CaseFilingRepository,
  type CaseRepository,
  type EvidenceActor,
  noChanges,
  type RecoveryCaseRecord,
} from './ports';

/**
 * Argent des frais de dossier (R-SD-04, ADR-060 ; décision du 2026-11-25, confirmée le 2026-12-01) :
 * les frais de dossier sont les frais d'étude du dossier, payés par un seul débit du portefeuille
 * prépayé du créancier et jamais remboursés, que le dossier soit accepté, refusé à l'examen, classé
 * faute de complément ou irrecouvrable. Il n'y a plus de forfait d'étude distinct.
 * - dossier seul : un débit (objet `recovery_case_fee` = le dossier, libellé « Frais de dossier
 *   RC-000123 ») ;
 * - dépôt groupé : un seul débit pour la somme des frais de ses dossiers (objet `recovery_case_fee`
 *   = le dépôt, libellé « Frais de dossier — dépôt DG-000012 (3 dossiers) »).
 * billing en tire le reçu (un débit, un reçu). Chaque appel à wallet a sa clé, propre au dossier ou au
 * dépôt : il se rejoue sans doublon, et la tâche des échéances rapproche un débit resté sans réponse.
 * Aucune donnée personnelle dans les libellés.
 */
export interface FeeDeps {
  cases: CaseRepository;
  wallet: WalletGateway;
  clock: Clock;
  ids: IdGenerator;
}

export interface FilingFeeDeps extends FeeDeps {
  filings: CaseFilingRepository;
}

export const caseFeeKey = (caseId: string) => `recovery:case-fee:${caseId}`;
export const filingFeeKey = (filingId: string) => `recovery:filing-fee:${filingId}`;

/** Refus métier de wallet (solde, clé…), par opposition à une panne : la demande n'a rien débité. */
export function isRefusal(error: unknown): error is AppError {
  return error instanceof AppError && error.kind !== 'UNAVAILABLE' && error.kind !== 'DEADLINE_EXCEEDED';
}

/** Solde insuffisant chez wallet → erreur du contrat, avec le montant manquant. */
export function translateRefusal(error: AppError): AppError {
  if (error.code !== 'WALLET_INSUFFICIENT_FUNDS') return error;
  const details = error.details as { missing?: { amount?: number }; balance?: { amount?: number } };
  return CaseErrors.insufficientFunds(Number(details.missing?.amount ?? 0), details.balance?.amount ?? null);
}

/**
 * Dossier envoyé en examen après le paiement de ses frais : statut, date d'envoi, score (R-SD-07),
 * journal (`fee.paid`, `case.submitted`) et `recovery.case.submitted`. `paidBy` décrit le débit au
 * journal (débit propre, ou débit unique du dépôt).
 */
function submitted(
  deps: Pick<FeeDeps, 'ids'>,
  record: RecoveryCaseRecord,
  settings: FullSettings,
  actor: EvidenceActor,
  now: Date,
  payment: { transactionId: string | null; paidBy: string },
): { record: RecoveryCaseRecord; changes: CaseChanges } {
  const state = unwrap(changeStatus(record, 'under_review'));
  const paid: RecoveryCaseRecord = {
    ...record,
    status: state.status,
    submittedAt: now,
    lastActionAt: now,
    updatedAt: now,
    fee: {
      ...record.fee,
      paidAt: now,
      debitTransactionId: payment.transactionId,
      debitAttemptedAt: null,
    },
  };
  const next = { ...paid, score: computeScore(paid, settings, now) };
  const changes = noChanges();
  changes.evidence.push(
    evidenceEntry(deps.ids, next, now, actor, {
      action: 'fee.paid',
      kind: 'payment',
      summary: `Frais d’étude du dossier payés ${payment.paidBy} : ${formatXof(next.fee.amount)} (non remboursables)`,
      amount: next.fee.amount,
    }),
    evidenceEntry(deps.ids, next, now, actor, {
      action: 'case.submitted',
      kind: 'status_changed',
      summary: 'Dossier envoyé à KSP pour l’examen de recevabilité',
    }),
  );
  changes.events.push({
    type: 'recovery.case.submitted',
    payload: {
      caseId: next.id,
      caseNumber: next.number,
      creditor: next.creditor,
      kind: next.kind,
      amountDue: { amount: amountDue(next), currency: 'XOF' },
      source: next.source,
      submittedAt: now.toISOString(),
    },
  });
  return { record: next, changes };
}

/**
 * Paiement des frais d'un dossier « frais à payer » : débit unique, puis envoi en examen
 * (`recovery.case.submitted`), score calculé (R-SD-07). La demande de débit est marquée avant
 * l'appel : sans réponse de wallet, la tâche des échéances la rapproche avant de supprimer le
 * dossier. Solde insuffisant : RECOVERY_INSUFFICIENT_FUNDS, rien n'est débité, marque levée.
 */
export async function payCaseFee(
  deps: FeeDeps,
  record: RecoveryCaseRecord,
  settings: FullSettings,
  actor: EvidenceActor,
): Promise<RecoveryCaseRecord> {
  const now = deps.clock.now();
  let current = record;
  let transactionId: string | null = null;
  if (current.fee.amount > 0) {
    if (current.fee.debitAttemptedAt === null) {
      current = await persist(
        deps.cases,
        { ...current, fee: { ...current.fee, debitAttemptedAt: now } },
        noChanges(),
        { now },
      );
    }
    try {
      const debit = await deps.wallet.debit({
        holder: current.creditor,
        amount: current.fee.amount,
        objectType: 'recovery_case_fee',
        objectId: current.id,
        idempotencyKey: caseFeeKey(current.id),
        description: `Frais de dossier ${current.number}`,
      });
      transactionId = debit.transactionId;
    } catch (error) {
      if (!isRefusal(error)) throw error;
      await persist(
        deps.cases,
        { ...current, fee: { ...current.fee, debitAttemptedAt: null } },
        noChanges(),
        {
          now,
        },
      );
      throw translateRefusal(error);
    }
  }
  const { record: next, changes } = submitted(deps, current, settings, actor, now, {
    transactionId,
    paidBy: 'par le portefeuille',
  });
  const outcome = await deps.cases.save(next, changes);
  if (outcome === 'saved') return { ...next, version: current.version + 1 };
  // Écriture concurrente : un rejeu a déjà enregistré le paiement, sinon le débit est rendu aussitôt.
  const latest = await deps.cases.find(current.id);
  if (latest?.fee.paidAt) return latest;
  if (transactionId) {
    await deps.wallet.refund({
      debitTransactionId: transactionId,
      reason: `Dossier ${current.number} modifié`,
    });
  }
  throw CaseErrors.concurrentUpdate(current.status);
}

/** Libellé du débit unique d'un dépôt : numéro du dépôt et nombre de dossiers, rien d'autre. */
export function filingFeeLabel(number: string, cases: number): string {
  return `Frais de dossier — dépôt ${number} (${cases} dossier${cases > 1 ? 's' : ''})`;
}

/**
 * Paiement des frais d'un dépôt groupé dont le mandat est signé : un seul débit du portefeuille
 * prépayé pour la somme des frais figés de ses dossiers, puis chaque dossier part en examen, dans une
 * seule écriture (dépôt et dossiers). Comme pour un dossier seul, la demande de débit est marquée sur
 * le dépôt avant l'appel (rapprochée par la tâche des échéances), un refus de wallet lève la marque
 * (solde insuffisant : RECOVERY_INSUFFICIENT_FUNDS avec le montant manquant), et un débit dont
 * l'écriture échoue est rendu aussitôt.
 */
export async function payFilingFee(
  deps: FilingFeeDeps,
  aggregate: CaseFilingAggregate,
  settings: FullSettings,
  actor: EvidenceActor,
): Promise<CaseFilingAggregate> {
  const now = deps.clock.now();
  let { filing } = aggregate;
  const { cases } = aggregate;
  const total = filingFeeTotal(cases.map((item) => item.fee.amount));
  let transactionId: string | null = null;
  if (total > 0) {
    if (filing.fee.debitAttemptedAt === null) {
      const marked = { ...filing, fee: { ...filing.fee, debitAttemptedAt: now }, updatedAt: now };
      if ((await deps.filings.save(marked, [])) !== 'saved')
        throw CaseErrors.concurrentUpdate('awaiting_fee');
      filing = { ...marked, version: filing.version + 1 };
    }
    try {
      const debit = await deps.wallet.debit({
        holder: filing.creditor,
        amount: total,
        objectType: 'recovery_case_fee',
        objectId: filing.id,
        idempotencyKey: filingFeeKey(filing.id),
        description: filingFeeLabel(filing.number, cases.length),
      });
      transactionId = debit.transactionId;
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const cleared = { ...filing, fee: { ...filing.fee, debitAttemptedAt: null }, updatedAt: now };
      await deps.filings.save(cleared, []);
      throw translateRefusal(error);
    }
  }
  const paidBy = `par le débit unique du dépôt ${filing.number} (${formatXof(total)} pour ${cases.length} dossier(s))`;
  const writes = cases.map((record) =>
    submitted(deps, record, settings, actor, now, { transactionId, paidBy }),
  );
  const paidFiling = {
    ...filing,
    fee: { debitAttemptedAt: null, paidAt: now, debitTransactionId: transactionId, total },
    updatedAt: now,
  };
  const outcome = await deps.filings.save(paidFiling, writes);
  if (outcome === 'saved') {
    return {
      filing: { ...paidFiling, version: filing.version + 1 },
      cases: writes.map((write) => ({ ...write.record, version: write.record.version + 1 })),
    };
  }
  const latest = await deps.filings.find(filing.id);
  if (latest?.filing.fee.paidAt) return latest;
  if (transactionId) {
    await deps.wallet.refund({
      debitTransactionId: transactionId,
      reason: `Dépôt ${filing.number} modifié`,
    });
  }
  throw CaseErrors.concurrentUpdate('awaiting_fee');
}
