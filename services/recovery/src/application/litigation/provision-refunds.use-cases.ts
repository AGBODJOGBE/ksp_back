import { isLocalDay, localDay, type LocalDay } from '../../domain/calendar';
import { allocateRefund, provisionsLeft } from '../../domain/litigation';
import { longDay } from '../amicable/debtor-messages';
import { requireCaseInScope } from '../cases/case-access';
import { CaseErrors } from '../cases/case-errors';
import { agentActor, evidenceEntry, requireIdempotencyKey, stableId } from '../cases/case-rules';
import { displayNames } from '../cases/case-views';
import { requireCaseId } from '../cases/creditor-cases.use-cases';
import { noChanges } from '../cases/ports';
import { MoneyErrors, optionalText } from '../money/money-rules';
import { FINANCE_ROLES, requireAmount } from '../money/offline-payments.use-cases';
import { CRITICAL_MFA_SECONDS, requireStaff } from '../shared/access';
import { formatXof, RecoveryErrors } from '../shared/errors';
import {
  type LitigationDeps,
  noLitigationWrites,
  type ProvisionRecord,
  type ProvisionRefundRecord,
} from './litigation.ports';
import { commitLitigation } from './litigation-rules';

/**
 * Reste des provisions rendu au créancier (ADR-060, point 10). Tant que le crédit partiel de wallet
 * n'existe pas, la finance rend le reste à la main (virement, Mobile Money) ; le dossier trace le
 * remboursement, sans aucune écriture chez wallet : l'écriture comptable de ce reste sur le compte
 * `ksp:recovery_provisions` reste à trancher par le comptable.
 *
 * Le reste se calcule sur les données du contentieux : provisions débitées moins les frais des actes
 * (imputés de la plus ancienne à la plus récente), moins ce qui est déjà rendu. Il ne se rend qu'une
 * fois le dossier clos : KSP n'avançant aucun frais, un acte encore à venir doit rester couvert.
 */

/** Provision et sa part prise par les frais des actes. */
export interface ProvisionView {
  provision: ProvisionRecord;
  used: number;
}

export interface ProvisionRefundView {
  refund: ProvisionRefundRecord;
  recordedByName: string;
  /** Provisions du dossier, de la plus ancienne à la plus récente. */
  provisions: ProvisionView[];
  /** Reste encore à rendre. */
  remainder: number;
}

/** Provisions du dossier et frais de ses actes, ramenés au reste de chacune. */
async function provisionBalances(deps: LitigationDeps, caseId: string) {
  const [provisions, acts] = await Promise.all([
    deps.litigation.provisions(caseId),
    deps.litigation.caseActs(caseId),
  ]);
  const costs = acts.reduce((sum, act) => sum + act.cost, 0);
  return { provisions, balances: provisionsLeft(provisions, costs) };
}

async function refundView(deps: LitigationDeps, refund: ProvisionRefundRecord): Promise<ProvisionRefundView> {
  const [{ provisions, balances }, names] = await Promise.all([
    provisionBalances(deps, refund.caseId),
    displayNames(deps.directory, [], [refund.recordedBy]),
  ]);
  return {
    refund,
    recordedByName: names.user(refund.recordedBy),
    provisions: provisions.map((provision, index) => ({ provision, used: balances[index]!.used })),
    remainder: balances.reduce((sum, balance) => sum + balance.left, 0),
  };
}

function requireRefundDay(value: string, now: Date): LocalDay {
  const day = value?.trim() ?? '';
  if (!isLocalDay(day) || day > localDay(now)) {
    throw RecoveryErrors.invalid('refundedOn', 'Date « AAAA-MM-JJ », au plus aujourd’hui.');
  }
  return day;
}

/**
 * Remboursement du reste des provisions (RecordProvisionRefund), saisi par la finance : montant au plus
 * le reste, référence du virement, jour et note. Les provisions dont le reste est rendu en entier
 * passent « rendues » (`refunded`). Idempotent par (auteur, clé).
 */
export class RecordProvisionRefundUseCase {
  constructor(private readonly deps: LitigationDeps) {}

  async execute(input: {
    caseId: string;
    idempotencyKey: string;
    amount: number | null;
    reference: string;
    refundedOn: string;
    note: string;
  }): Promise<ProvisionRefundView> {
    const now = this.deps.clock.now();
    const staff = requireStaff(FINANCE_ROLES, CRITICAL_MFA_SECONDS, now.getTime());
    const key = requireIdempotencyKey(input.idempotencyKey);
    const record = requireCaseInScope(await this.deps.cases.find(requireCaseId(input.caseId)), staff);
    const known = await this.deps.litigation.provisionRefundByKey(staff.userId, key);
    if (known) {
      if (known.caseId !== record.id) throw RecoveryErrors.keyReused();
      return refundView(this.deps, known);
    }
    if (record.status !== 'closed') {
      throw CaseErrors.invalidTransition(
        record.status,
        'Le reste des provisions se rend au créancier une fois le dossier clos.',
        record.stage,
      );
    }
    const amount = requireAmount('amount', input.amount);
    const reference = optionalText('reference', input.reference, 100);
    if (!reference) {
      throw RecoveryErrors.invalid('reference', 'Référence du virement ou du transfert obligatoire.');
    }
    const refundedOn = requireRefundDay(input.refundedOn, now);
    const note = optionalText('note', input.note, 1000);
    const { provisions, balances } = await provisionBalances(this.deps, record.id);
    const remainder = balances.reduce((sum, balance) => sum + balance.left, 0);
    if (amount > remainder) {
      throw MoneyErrors.amountInvalid(
        remainder,
        `Le remboursement ne peut dépasser le reste des provisions (${formatXof(remainder)}).`,
      );
    }
    const shares = allocateRefund(
      balances.map((balance) => balance.left),
      amount,
    );
    const litigation = noLitigationWrites();
    provisions.forEach((provision, index) => {
      const share = shares[index]!;
      if (share === 0) return;
      litigation.provisions.push({
        row: {
          ...provision,
          refunded: provision.refunded + share,
          status: share === balances[index]!.left ? 'refunded' : provision.status,
        },
        expected: provision.consumed,
      });
    });
    const refund: ProvisionRefundRecord = {
      id: stableId('recovery-provision-refund', staff.userId, key),
      caseId: record.id,
      amount,
      reference,
      refundedOn,
      note,
      recordedBy: staff.userId,
      idempotencyKey: key,
      recordedAt: now,
    };
    litigation.provisionRefunds.push(refund);
    const left = remainder - amount;
    const changes = noChanges();
    changes.evidence.push(
      evidenceEntry(this.deps.ids, record, now, agentActor(staff.userId), {
        action: 'provision.refunded',
        kind: 'payment',
        summary:
          `Reste des provisions de ${formatXof(amount)} rendu au créancier par la finance le ` +
          `${longDay(refundedOn)}` +
          (left > 0 ? ` ; reste à rendre : ${formatXof(left)}` : ''),
        amount,
      }),
    );
    changes.audit.push({
      actorId: staff.userId,
      action: 'provision.refunded',
      entityType: 'recovery_case',
      entityId: record.id,
      at: now,
      details: {
        amount,
        refundId: refund.id,
        provisionIds: litigation.provisions.map((write) => write.row.id),
      },
    });
    // Sous le verrou du dossier : deux remboursements simultanés ne rendent jamais plus que le reste.
    await commitLitigation(this.deps, { record, changes, litigation });
    return refundView(this.deps, refund);
  }
}
