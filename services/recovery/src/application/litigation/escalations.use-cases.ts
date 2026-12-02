import { localDay } from '../../domain/calendar';
import { advanceStage } from '../../domain/case';
import { type DecisionKind, expireDecision, openDecision } from '../../domain/decision';
import {
  escalationRequest,
  type FeeLine,
  feeQuoteTotals,
  PAID_STAGES,
  type PaidStage,
  partnerFitsStage,
} from '../../domain/litigation';
import { type PartnerKind } from '../../domain/partner';
import { type DecisionRecord } from '../amicable/amicable.ports';
import {
  applyStageMove,
  decisionRequested,
  mainDebtor,
  optionalInstant,
  optionalText,
  requireActive,
  STAGE_LABELS,
} from '../amicable/amicable-rules';
import { longDay } from '../amicable/debtor-messages';
import { BAILIFF_SKIP_APPROVED, type DecisionView } from '../amicable/decisions.use-cases';
import { requireCaseInScope } from '../cases/case-access';
import { CaseErrors } from '../cases/case-errors';
import { isRefusal, translateRefusal } from '../cases/case-fees';
import { UUID } from '../cases/case-input';
import {
  agentActor,
  amountDue,
  creditorActor,
  debtorDisplayName,
  evidenceEntry,
  requireIdempotencyKey,
  stableId,
  SYSTEM,
} from '../cases/case-rules';
import { displayNames } from '../cases/case-views';
import { caseSubject, requireCaseId } from '../cases/creditor-cases.use-cases';
import { noChanges, type RecoveryCaseRecord } from '../cases/ports';
import { CaseClosure, closeRecord } from '../money/case-closure.service';
import { loadSettings } from '../settings.use-cases';
import { CRITICAL_MFA_SECONDS, requireStaff } from '../shared/access';
import { formatXof, RecoveryErrors, unwrap } from '../shared/errors';
import { type EscalationAnswer, type EscalationDecisions, type FeeQuoteView } from './escalation.port';
import {
  type FeeQuoteRecord,
  type LitigationCommit,
  type LitigationDeps,
  type LitigationWrites,
  noLitigationWrites,
  type PartnerRecord,
  type ProvisionRecord,
} from './litigation.ports';
import {
  commitLitigation,
  LEGAL_ROLES,
  LitigationErrors,
  oneLine,
  PAID_STAGE_LABELS,
  PARTNER_KIND_LABELS,
} from './litigation-rules';
import { feeQuoteView } from './litigation-views';

/**
 * Étapes payantes (R-PR-04, UC-RC-06) : le juriste soumet au créancier le devis des frais d'huissier, de
 * greffe ou d'avocat, avec le partenaire proposé (R-HU-02) ; le créancier l'accepte en ligne, ce qui
 * débite la provision de son portefeuille prépayé (le total du devis : KSP n'avance jamais de frais,
 * ADR-060 point 10) et ouvre l'étape ; sans accord dans le délai, le dossier est clos « abandon par le
 * créancier » si l'accord était encore possible. Une provision complémentaire (dépassement, nouveau
 * partenaire) suit le même chemin, à l'étape en cours.
 */

const TEMPLATE = 'recovery_fee_quote';
const ESCALATION_KINDS: Record<PaidStage, DecisionKind> = {
  bailiff: 'bailiff_escalation',
  litigation: 'litigation_escalation',
};
/** Clé du débit de la provision chez wallet : une par devis, rejouable. */
export const provisionKey = (feeQuoteId: string) => `recovery:provision:${feeQuoteId}`;

export const isEscalationDecision = (kind: DecisionKind) =>
  kind === 'bailiff_escalation' || kind === 'litigation_escalation';

/** Catégorie d'une ligne du modèle de devis : greffe d'après son libellé, sinon le métier du partenaire. */
function lineCategory(label: string, kind: PartnerKind): 'bailiff' | 'court_registry' | 'lawyer' {
  if (/greffe/i.test(label)) return 'court_registry';
  return kind === 'lawyer' ? 'lawyer' : 'bailiff';
}

async function escalationView(
  deps: LitigationDeps,
  quote: FeeQuoteRecord,
  decision: DecisionRecord,
  caseNumber: string,
): Promise<{ quote: FeeQuoteView; decision: DecisionView }> {
  const view = await feeQuoteView(deps, quote);
  return {
    quote: view,
    decision: { decision, caseNumber, plan: null, settlement: null, dispute: null, feeQuote: view },
  };
}

/**
 * Devis soumis au créancier (RequestEscalation) : décision `bailiff_escalation` ou
 * `litigation_escalation` (15 jours, ou jusqu'à la validité du devis si elle est plus proche), PDF du
 * modèle `recovery_fee_quote`, `recovery.decision.requested`. Rejoué avec la même clé : le même devis.
 */
export class RequestEscalationUseCase {
  constructor(private readonly deps: LitigationDeps) {}

  async execute(input: {
    caseId: string;
    idempotencyKey: string;
    stage: string;
    partnerId: string;
    lines: readonly { label: string; amount: number | null }[];
    validUntil: string;
    note: string;
  }): Promise<{ quote: FeeQuoteView; decision: DecisionView }> {
    const now = this.deps.clock.now();
    const staff = requireStaff(LEGAL_ROLES, CRITICAL_MFA_SECONDS, now.getTime());
    const key = requireIdempotencyKey(input.idempotencyKey);
    const record = requireCaseInScope(await this.deps.cases.find(requireCaseId(input.caseId)), staff);
    const quoteId = stableId('recovery-fee-quote', record.id, staff.userId, key);
    const known = await this.deps.litigation.feeQuote(quoteId);
    if (known) {
      const decision = await this.deps.amicable.decision(known.decisionId);
      if (decision) return escalationView(this.deps, known, decision, record.number);
    }
    const stage = input.stage as PaidStage;
    if (!PAID_STAGES.includes(stage))
      throw RecoveryErrors.invalid('stage', 'Valeur attendue : bailiff, litigation.');
    requireActive(record);
    const kind = unwrap(escalationRequest(record, stage, await this.bailiffQuoteOpen(record, now)));
    for (const pending of PAID_STAGES) {
      if (await this.deps.amicable.pendingDecision(record.id, ESCALATION_KINDS[pending])) {
        throw CaseErrors.invalidTransition(
          record.status,
          'Un devis attend déjà la décision du créancier.',
          record.stage,
        );
      }
    }
    const partner = await this.requirePartner(input.partnerId, stage);
    const lines = this.lines(input.lines);
    const totals = feeQuoteTotals(lines);
    if (!totals.ok) throw RecoveryErrors.invalid('lines', totals.reason);
    const validUntil = optionalInstant('validUntil', input.validUntil);
    if (!validUntil || validUntil <= now) {
      throw RecoveryErrors.invalid('validUntil', 'Date de validité du devis à venir.');
    }
    const note = optionalText('note', input.note, 1000);
    const due = amountDue(record);
    if (due <= 0)
      throw CaseErrors.invalidTransition(record.status, 'Plus rien n’est dû sur ce dossier.', record.stage);
    const { settings } = await loadSettings(this.deps.settings);
    const decisionKind = ESCALATION_KINDS[stage];
    const opened = openDecision(decisionKind, now, settings);
    const expiresAt = validUntil < opened.expiresAt ? validUntil : opened.expiresAt;
    const names = await displayNames(this.deps.directory, [record.creditor], []);
    const creditorName = names.holder(record.creditor);
    if (!creditorName) throw RecoveryErrors.dependencyUnavailable('identity');
    const document = await this.deps.documents.generate({
      template: TEMPLATE,
      variables: {
        caseReference: record.number,
        creditor: { name: oneLine(creditorName, 200) },
        debtor: { name: oneLine(debtorDisplayName(mainDebtor(record)), 200) || 'Débiteur' },
        stage,
        partner: {
          kind: partner.kind,
          name: oneLine(partner.name, 200),
          ...(partner.office ? { office: oneLine(partner.office, 200) } : {}),
        },
        amountDue: due,
        lines: lines.map((line) => ({ category: lineCategory(line.label, partner.kind), ...line })),
        total: totals.value.total,
        provision: totals.value.provision,
        acceptBy: localDay(expiresAt),
      },
      subject: caseSubject(record.id),
      idempotencyKey: `recovery:fee-quote:${quoteId}`,
    });
    const decision: DecisionRecord = {
      id: stableId('recovery-fee-quote-decision', quoteId),
      caseId: record.id,
      kind: decisionKind,
      status: 'pending',
      payload: { feeQuoteId: quoteId },
      requestedBy: staff.userId,
      requestedAt: now,
      expiresAt,
      decidedAt: null,
      decidedBy: null,
      answer: null,
    };
    const quote: FeeQuoteRecord = {
      id: quoteId,
      caseId: record.id,
      decisionId: decision.id,
      stage,
      partnerId: partner.id,
      lines,
      total: totals.value.total,
      provision: totals.value.provision,
      documentId: document.id,
      documentNumber: document.number,
      validUntil,
      status: 'pending',
      note,
      createdBy: staff.userId,
      createdAt: now,
      answeredAt: null,
      debitRequestedAt: null,
    };
    const actor = agentActor(staff.userId);
    const next: RecoveryCaseRecord = {
      ...record,
      documents: [
        ...record.documents,
        {
          id: stableId('recovery-fee-quote-document', quoteId),
          kind: 'fee_quote',
          label: `Devis des frais ${document.number}`,
          fileId: null,
          documentId: document.id,
          visibleToPartner: false,
          visibleToDebtor: false,
          addedBy: actor,
          addedAt: now,
        },
      ],
    };
    const object =
      kind === 'top_up'
        ? `Provision complémentaire (étape « ${PAID_STAGE_LABELS[stage]} »)`
        : `Passage à l’étape « ${PAID_STAGE_LABELS[stage]} »`;
    const changes = noChanges();
    changes.evidence.push(
      evidenceEntry(this.deps.ids, next, now, actor, {
        action: 'decision.requested',
        kind: 'decision',
        summary:
          `${object} soumis au créancier jusqu’au ${longDay(localDay(expiresAt))} : devis ${document.number} ` +
          `de ${formatXof(quote.total)} (${PARTNER_KIND_LABELS[partner.kind]} ${oneLine(partner.name, 200)}), ` +
          `provision de ${formatXof(quote.provision)}`,
        amount: quote.provision,
        ref: { type: 'document', id: document.id },
      }),
    );
    changes.events.push(decisionRequested(next, decision));
    changes.audit.push({
      actorId: staff.userId,
      action: 'escalation.requested',
      entityType: 'recovery_case',
      entityId: record.id,
      at: now,
      details: {
        feeQuoteId: quoteId,
        decisionId: decision.id,
        stage,
        partnerId: partner.id,
        total: quote.total,
      },
    });
    const litigation = noLitigationWrites();
    litigation.feeQuotes.push({ row: quote, expected: null });
    litigation.decisions.push({ row: decision, expected: null });
    await commitLitigation(this.deps, { record: next, changes, litigation });
    return escalationView(this.deps, quote, decision, record.number);
  }

  /**
   * Devis de l'huissier recevable depuis la mise en demeure : son délai est écoulé après la remise, ou
   * le dossier y est arrivé par un saut vers l'huissier accepté par le créancier (R-PR-03), qui
   * n'attend pas ce délai. L'étape huissier ne s'ouvre qu'à l'acceptation du devis (R-PR-04).
   */
  private async bailiffQuoteOpen(record: RecoveryCaseRecord, now: Date): Promise<boolean> {
    const notices = await this.deps.litigation.notices(record.id, 'formal_notice');
    if (notices.some((notice) => notice.deadlineAt !== null && notice.deadlineAt <= now)) return true;
    if (record.stage !== 'formal_notice') return false;
    const start = await this.deps.amicable.stageStart(record.id);
    return (
      start !== null && (await this.deps.amicable.hasEvidence(record.id, BAILIFF_SKIP_APPROVED, start.at))
    );
  }

  private async requirePartner(partnerId: string, stage: PaidStage): Promise<PartnerRecord> {
    const partner = UUID.test(partnerId ?? '')
      ? await this.deps.litigation.partner(partnerId.toLowerCase())
      : null;
    if (!partner) throw LitigationErrors.partnerNotFound();
    if (partner.status !== 'active') throw LitigationErrors.partnerNotActive(partner.status);
    if (!partnerFitsStage(partner.kind, stage)) {
      throw RecoveryErrors.invalid('partnerId', 'L’étape « huissier » se confie à un huissier de justice.');
    }
    return partner;
  }

  private lines(input: readonly { label: string; amount: number | null }[]): FeeLine[] {
    return input.map((line) => {
      const label = oneLine(line.label ?? '', 1000);
      if (label.length === 0 || label.length > 140) {
        throw RecoveryErrors.invalid('lines', 'Libellé de 1 à 140 caractères sur chaque ligne.');
      }
      if (line.amount === null || !Number.isSafeInteger(line.amount) || line.amount <= 0) {
        throw RecoveryErrors.invalid(
          'lines',
          'Montant entier en FCFA, strictement positif, sur chaque ligne.',
        );
      }
      return { label, amount: line.amount };
    });
  }
}

/** Nouvelles écritures de l'acceptation d'un devis tant que la décision attend encore (dossier modifié). */
const ACCEPT_RETRIES = 3;

/** Débit de la provision d'un devis : mêmes paramètres à l'acceptation et au rapprochement (clé du devis). */
function provisionDebit(record: Pick<RecoveryCaseRecord, 'creditor' | 'number'>, quote: FeeQuoteRecord) {
  return {
    holder: record.creditor,
    amount: quote.provision,
    objectType: 'recovery_provision',
    objectId: quote.id,
    idempotencyKey: provisionKey(quote.id),
    description: `Provision des frais ${record.number}`,
  };
}

/** Refus de wallet qui prouvent qu'il n'y a rien à rendre : aucun débit sous la clé, ou déjà remboursé. */
const NOTHING_TO_REFUND = new Set(['WALLET_INSUFFICIENT_FUNDS', 'WALLET_DEBIT_REFUNDED']);

/**
 * Décisions des étapes payantes, pour la procédure amiable (lot R4) : devis présenté avec la décision,
 * réponse du créancier exécutée, expiration (R-PR-04).
 *
 * Aucun argent ne reste sur le compte des provisions sans provision enregistrée : le débit est marqué
 * sur le devis avant l'appel à wallet (`debitRequestedAt`) ; la marque est levée avec la provision
 * enregistrée ou, une fois que le devis n'attend plus de décision (refusé, échu, retiré), par le
 * rapprochement : la même clé est rejouée chez wallet puis le débit est rendu si aucune provision ne le
 * référence. Tant que la décision attend, le débit n'est jamais rendu : un nouvel accord avec la même
 * clé retrouve le même débit.
 */
export class EscalationDecisionsService implements EscalationDecisions {
  private readonly closure: CaseClosure;

  constructor(private readonly deps: LitigationDeps) {
    this.closure = new CaseClosure(deps);
  }

  async feeQuote(id: string): Promise<FeeQuoteView | null> {
    const quote = await this.deps.litigation.feeQuote(id);
    return quote ? feeQuoteView(this.deps, quote) : null;
  }

  /**
   * Accord : provision débitée du portefeuille prépayé (solde insuffisant : RECOVERY_INSUFFICIENT_FUNDS,
   * à rejouer avec la même clé après la recharge), devis accepté, étape payante ouverte (sauf provision
   * complémentaire), dans la transaction de la décision. Écriture refusée alors que la décision attend
   * encore (dossier modifié entre-temps) : relue et réécrite avec le même débit. Accord concurrent avec
   * une autre clé : le débit est celui de la provision enregistrée par le premier, rien n'est rendu et
   * le résultat du premier est rendu. Refus : devis refusé, le dossier reste à son étape. Si la décision
   * n'attend plus (refusée ou échue entre-temps), le débit est rendu.
   */
  async answer(input: EscalationAnswer): Promise<void> {
    const { decision } = input;
    const now = this.deps.clock.now();
    let record = input.record;
    const found = decision.payload.feeQuoteId
      ? await this.deps.litigation.feeQuote(decision.payload.feeQuoteId)
      : null;
    if (!found || found.status !== 'pending') {
      throw CaseErrors.invalidTransition(record.status, 'Ce devis n’attend plus de décision.', record.stage);
    }
    let quote: FeeQuoteRecord = found;
    if (input.answer !== 'approve') {
      await this.reject(input, quote, now);
      return;
    }
    requireActive(record);
    unwrap(escalationRequest(record, quote.stage, true));
    if (quote.debitRequestedAt === null) quote = await this.markDebit(record, quote, now);
    let debit: { transactionId: string; created: boolean };
    try {
      debit = await this.deps.wallet.debit(provisionDebit(record, quote));
    } catch (error) {
      // Panne : la marque reste et le débit éventuel est rapproché. Refus : rien n'est débité.
      if (!isRefusal(error)) throw error;
      await this.deps.litigation.commit({
        changes: noChanges(),
        litigation: {
          ...noLitigationWrites(),
          feeQuotes: [{ row: { ...quote, debitRequestedAt: null }, expected: 'pending' }],
        },
      });
      throw translateRefusal(error);
    }
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.deps.litigation.commit(this.acceptance(input, record, quote, debit, now));
      if (outcome === 'saved') return;
      // Accord concurrent (autre clé) : sa provision référence ce même débit, rien n'est rendu.
      const quoteId = quote.id;
      const provisions = await this.deps.litigation.provisions(record.id);
      if (provisions.some((provision) => provision.feeQuoteId === quoteId)) return;
      const [latest, latestQuote, latestRecord] = await Promise.all([
        this.deps.amicable.decision(decision.id),
        this.deps.litigation.feeQuote(quoteId),
        this.deps.cases.find(record.id),
      ]);
      if (latest?.status === 'pending' && latestQuote?.status === 'pending' && latestRecord) {
        // Dossier modifié entre-temps : réécrit avec le même débit si l'accord est encore possible.
        // Sinon, ou après trop d'essais, la décision attend encore : le débit reste marqué, retrouvé par
        // un nouvel accord, ou rendu au refus, à l'échéance ou par la tâche.
        requireActive(latestRecord);
        unwrap(escalationRequest(latestRecord, latestQuote.stage, true));
        if (attempt >= ACCEPT_RETRIES) throw CaseErrors.concurrentUpdate(latestRecord.status);
        record = latestRecord;
        quote = latestQuote;
        continue;
      }
      // La décision ne peut plus être prise : le débit, qu'aucune provision ne référence, est rendu.
      await this.settleDebitQuietly(quoteId);
      throw CaseErrors.invalidTransition(record.status, 'Ce devis n’attend plus de décision.', record.stage);
    }
  }

  /** Refus du créancier : devis refusé, le dossier reste à son étape ; un débit marqué est rapproché. */
  private async reject(input: EscalationAnswer, quote: FeeQuoteRecord, now: Date): Promise<void> {
    const { record, decision } = input;
    const litigation = noLitigationWrites();
    litigation.decisions.push({
      row: {
        ...decision,
        status: 'rejected',
        decidedAt: now,
        decidedBy: input.creditorUserId,
        answer: {
          answer: input.answer,
          comment: input.comment,
          fileIds: [],
          idempotencyKey: input.idempotencyKey,
        },
      },
      expected: 'pending',
    });
    litigation.feeQuotes.push({
      row: { ...quote, status: 'rejected', answeredAt: now },
      expected: 'pending',
    });
    const changes = noChanges();
    changes.evidence.push(
      evidenceEntry(this.deps.ids, record, now, creditorActor(input.creditorUserId), {
        action: 'decision.answered',
        kind: 'decision',
        summary: `Devis ${quote.documentNumber} refusé par le créancier : l’étape « ${PAID_STAGE_LABELS[quote.stage]} » n’est pas engagée`,
      }),
    );
    await commitLitigation(this.deps, { touch: { caseId: record.id, at: now }, changes, litigation });
    if (quote.debitRequestedAt) await this.settleDebitQuietly(quote.id);
  }

  /** Débit de la provision marqué sur le devis avant l'appel à wallet. */
  private async markDebit(
    record: RecoveryCaseRecord,
    quote: FeeQuoteRecord,
    now: Date,
  ): Promise<FeeQuoteRecord> {
    const marked = { ...quote, debitRequestedAt: now };
    const outcome = await this.deps.litigation.commit({
      changes: noChanges(),
      litigation: { ...noLitigationWrites(), feeQuotes: [{ row: marked, expected: 'pending' }] },
    });
    if (outcome !== 'saved') {
      throw CaseErrors.invalidTransition(record.status, 'Ce devis n’attend plus de décision.', record.stage);
    }
    return marked;
  }

  /** Écritures de l'accord : décision, provision (marque levée), devis accepté, étape ouverte. */
  private acceptance(
    input: EscalationAnswer,
    record: RecoveryCaseRecord,
    quote: FeeQuoteRecord,
    debit: { transactionId: string },
    now: Date,
  ): LitigationCommit {
    const { decision } = input;
    const actor = creditorActor(input.creditorUserId);
    const kind = unwrap(escalationRequest(record, quote.stage, true));
    const changes = noChanges();
    const litigation = noLitigationWrites();
    litigation.decisions.push({
      row: {
        ...decision,
        status: 'approved',
        decidedAt: now,
        decidedBy: input.creditorUserId,
        answer: {
          answer: input.answer,
          comment: input.comment,
          fileIds: [],
          idempotencyKey: input.idempotencyKey,
        },
      },
      expected: 'pending',
    });
    const provision: ProvisionRecord = {
      id: stableId('recovery-provision', quote.id),
      caseId: record.id,
      feeQuoteId: quote.id,
      decisionId: decision.id,
      amount: quote.provision,
      consumed: 0,
      refunded: 0,
      status: 'paid',
      debitTransactionId: debit.transactionId,
      paidAt: now,
    };
    litigation.provisions.push({ row: provision, expected: null });
    litigation.feeQuotes.push({
      row: { ...quote, status: 'accepted', answeredAt: now, debitRequestedAt: null },
      expected: 'pending',
    });
    let next: RecoveryCaseRecord | null = null;
    if (kind === 'escalation') {
      next = applyStageMove(
        this.deps.ids,
        record,
        unwrap(advanceStage(record, quote.stage, true)),
        {
          actor,
          changedBy: 'staff',
          reason: `Devis ${quote.documentNumber} accepté et provision payée par le créancier`,
          at: now,
        },
        changes,
      );
    }
    changes.evidence.push(
      evidenceEntry(this.deps.ids, record, now, actor, {
        action: 'decision.answered',
        kind: 'decision',
        summary:
          `Devis ${quote.documentNumber} accepté par le créancier : provision de ${formatXof(quote.provision)} ` +
          `payée par son portefeuille` +
          (next ? ` ; passage à l’étape « ${STAGE_LABELS[quote.stage]} »` : ''),
        amount: quote.provision,
      }),
    );
    return {
      ...(next ? { record: { ...next, lastActionAt: now } } : { touch: { caseId: record.id, at: now } }),
      changes,
      litigation,
    };
  }

  /**
   * Devis sans réponse à l'échéance (R-PR-04) : décision et devis expirés. Le dossier n'est clos
   * « abandon par le créancier » que si l'accord était encore possible (dossier actif, devis encore
   * recevable à son étape) : clôture et expiration dans une seule transaction, effets de la clôture
   * ensuite. Sinon (dossier suspendu, échéancier signé entre-temps…), le devis expire sans clôture. Un
   * débit de provision marqué est rapproché. Rejouable : une décision déjà tranchée n'est pas reprise.
   */
  async expire(decision: DecisionRecord): Promise<boolean> {
    const now = this.deps.clock.now();
    const expired = expireDecision({ ...decision, createdAt: decision.requestedAt }, now);
    if (!expired) return false;
    const record = await this.deps.cases.find(decision.caseId);
    if (!record) return false;
    const quote = decision.payload.feeQuoteId
      ? await this.deps.litigation.feeQuote(decision.payload.feeQuoteId)
      : null;
    const closable =
      quote !== null && record.status === 'active' && escalationRequest(record, quote.stage, true).ok;
    const changes = noChanges();
    changes.evidence.push(
      evidenceEntry(this.deps.ids, record, now, SYSTEM, {
        action: 'decision.expired',
        kind: 'decision',
        summary: closable
          ? 'Étape payante sans accord du créancier dans le délai : dossier clos, abandon par le créancier'
          : 'Devis d’une étape payante expiré sans réponse du créancier ; l’accord n’étant plus possible, ' +
            'le dossier reste ouvert',
      }),
    );
    const litigation = expiredRows(decision, quote, now);
    let commit: LitigationCommit = { touch: { caseId: record.id, at: now }, changes, litigation };
    if (closable) {
      const closed = closeRecord(
        this.deps.ids,
        record,
        {
          reason: 'abandoned_by_creditor',
          actor: SYSTEM,
          note: 'Étape payante sans accord du créancier dans le délai (R-PR-04)',
          staff: null,
        },
        now,
        changes,
      );
      commit = {
        record: { ...closed.record, lastActionAt: now },
        closure: closed.closure,
        changes,
        litigation,
      };
    }
    if ((await this.deps.litigation.commit(commit)) !== 'saved') return false;
    if (closable) await this.closure.completeQuietly(record.id);
    if (quote?.debitRequestedAt) await this.settleDebitQuietly(quote.id);
    return true;
  }

  /**
   * Devis en attente retirés (échéancier signé : la procédure ne passe plus à une étape payante) :
   * décisions et devis expirés sans clôture, débit marqué rapproché. Idempotent.
   */
  async withdraw(caseId: string, reason: string): Promise<number> {
    const record = await this.deps.cases.find(caseId);
    if (!record) return 0;
    let withdrawn = 0;
    for (const stage of PAID_STAGES) {
      const decision = await this.deps.amicable.pendingDecision(caseId, ESCALATION_KINDS[stage]);
      if (!decision) continue;
      const now = this.deps.clock.now();
      const quote = decision.payload.feeQuoteId
        ? await this.deps.litigation.feeQuote(decision.payload.feeQuoteId)
        : null;
      const changes = noChanges();
      changes.evidence.push(
        evidenceEntry(this.deps.ids, record, now, SYSTEM, {
          action: 'decision.withdrawn',
          kind: 'decision',
          summary: `Devis${quote ? ` ${quote.documentNumber}` : ''} retiré : ${reason}`,
        }),
      );
      const outcome = await this.deps.litigation.commit({
        touch: { caseId, at: now },
        changes,
        litigation: expiredRows(decision, quote, now),
      });
      if (outcome !== 'saved') continue;
      withdrawn += 1;
      if (quote?.debitRequestedAt) await this.settleDebitQuietly(quote.id);
    }
    return withdrawn;
  }

  /**
   * Rapprochement du débit de la provision d'un devis qui n'attend plus de décision : sans provision
   * enregistrée, la même clé est rejouée chez wallet (le débit fait est rendu ; s'il n'avait pas eu
   * lieu, il est fait puis rendu aussitôt), puis la marque est levée. Vrai si le devis est rapproché
   * par cet appel ; lève si wallet manque (repris par la tâche).
   */
  async settleDebit(quoteId: string): Promise<boolean> {
    const quote = await this.deps.litigation.feeQuote(quoteId);
    if (!quote || quote.debitRequestedAt === null || quote.status === 'pending') return false;
    const record = await this.deps.cases.find(quote.caseId);
    if (!record) return false;
    const provisions = await this.deps.litigation.provisions(quote.caseId);
    const changes = noChanges();
    if (!provisions.some((provision) => provision.feeQuoteId === quote.id)) {
      let transactionId: string | null = null;
      try {
        transactionId = (await this.deps.wallet.debit(provisionDebit(record, quote))).transactionId;
      } catch (error) {
        if (!(isRefusal(error) && NOTHING_TO_REFUND.has(error.code))) throw error;
      }
      if (transactionId) {
        await this.deps.wallet.refund({
          debitTransactionId: transactionId,
          reason: `Devis ${quote.documentNumber} sans suite`,
        });
        changes.evidence.push(
          evidenceEntry(this.deps.ids, record, this.deps.clock.now(), SYSTEM, {
            action: 'provision.debit_refunded',
            kind: 'payment',
            summary:
              `Provision du devis ${quote.documentNumber} non engagée : ${formatXof(quote.provision)} ` +
              'rendus au portefeuille du créancier',
            amount: quote.provision,
          }),
        );
      }
    }
    const outcome = await this.deps.litigation.commit({
      changes,
      litigation: {
        ...noLitigationWrites(),
        feeQuotes: [{ row: { ...quote, debitRequestedAt: null }, expected: quote.status }],
      },
    });
    return outcome === 'saved';
  }

  /** Rapprochement sans lever : la tâche du contentieux reprend un échec. */
  private async settleDebitQuietly(quoteId: string): Promise<void> {
    try {
      await this.settleDebit(quoteId);
    } catch {
      // Repris par la tâche : devis sans décision attendue, débit encore marqué.
    }
  }

  /** Tâche : débits de provision encore marqués sur des devis qui n'attendent plus de décision. */
  async settleDebits(limit = 50): Promise<{ settled: number; failed: number }> {
    const report = { settled: 0, failed: 0 };
    for (const quote of await this.deps.litigation.unsettledProvisionDebits(limit)) {
      try {
        if (await this.settleDebit(quote.id)) report.settled += 1;
      } catch {
        report.failed += 1;
      }
    }
    return report;
  }
}

/** Décision et devis encore en attente, expirés. */
function expiredRows(decision: DecisionRecord, quote: FeeQuoteRecord | null, now: Date): LitigationWrites {
  const litigation = noLitigationWrites();
  litigation.decisions.push({ row: { ...decision, status: 'expired', decidedAt: now }, expected: 'pending' });
  if (quote?.status === 'pending') {
    litigation.feeQuotes.push({
      row: { ...quote, status: 'expired', answeredAt: now },
      expected: 'pending',
    });
  }
  return litigation;
}

/**
 * Tâche du contentieux, rapprochement des provisions : un débit demandé à wallet sans provision
 * enregistrée (réponse perdue, devis refusé, échu ou retiré entre-temps) est rendu au créancier.
 */
export class SettleProvisionDebitsUseCase {
  private readonly escalations: EscalationDecisionsService;

  constructor(deps: LitigationDeps) {
    this.escalations = new EscalationDecisionsService(deps);
  }

  execute(): Promise<{ settled: number; failed: number }> {
    return this.escalations.settleDebits();
  }
}

/**
 * Échéancier signé par le débiteur : les devis des étapes payantes encore en attente du créancier sont
 * retirés (décision et devis expirés, sans clôture du dossier). Sans effet s'il n'y en a pas.
 */
export class WithdrawPendingEscalationsUseCase {
  private readonly escalations: EscalationDecisionsService;

  constructor(deps: LitigationDeps) {
    this.escalations = new EscalationDecisionsService(deps);
  }

  execute(input: { caseId: string }): Promise<number> {
    return this.escalations.withdraw(input.caseId, 'échéancier signé par le débiteur');
  }
}
