import { createHash } from 'node:crypto';
import { AppError } from '@ksp/platform';
import { localDay } from '../../domain/calendar';
import { changeStatus } from '../../domain/case';
import { filingFeeTotal, filingStatus, type FilingStatus, MAX_FILING_CASES } from '../../domain/filing';
import { type PlanOffer } from '../../domain/payment-plan';
import {
  CASE_FEE_NOTICE,
  caseFee,
  type PricingObject,
  type PricingRule,
  resolveRule,
} from '../../domain/pricing';
import { describeCommission } from '../pricing.use-cases';
import { loadSettings } from '../settings.use-cases';
import { formatXof, RecoveryErrors, unwrap } from '../shared/errors';
import { creditorWriter, sameHolder } from './case-access';
import { CaseErrors } from './case-errors';
import { payFilingFee } from './case-fees';
import { type CaseContent, caseContentFrom, type CaseInputData, UUID, withContent } from './case-input';
import {
  amountDue,
  creditorActor,
  emptyCase,
  evidenceEntry,
  requireClaimsEvidence,
  requireIdempotencyKey,
  stableId,
} from './case-rules';
import { MANDATE_SIGNATURE_CONSUMER } from './case-deadlines.use-cases';
import {
  attachFiles,
  type CaseDeps,
  contentDue,
  duplicatesError,
  evidenceDocument,
  MANDATE_DURATION_MONTHS,
  mandateCase,
  mandateCreditor,
  requireMinimum,
  similarityProbe,
  sameContent,
} from './creditor-cases.use-cases';
import { displayNames } from './case-views';
import {
  type CaseChanges,
  type CaseFilingAggregate,
  type CaseFilingRecord,
  noChanges,
  type RecoveryCaseRecord,
} from './ports';

/**
 * Dépôt groupé (ADR-060, complément du 2026-12-01) : le créancier saisit en une fois jusqu'à
 * 50 dossiers, un par débiteur et par dette (débiteur principal, codébiteurs, caution comme pour un
 * dossier seul), chacun avec ses créances et ses pièces, chaque créance prouvée par au moins une
 * pièce. Les dossiers sont créés en brouillon et reliés par le dépôt ; le créancier signe un seul
 * mandat groupé (un seul code) qui liste les dossiers, chacun avec sa tarification figée, puis paie
 * la somme des frais par un seul débit du portefeuille prépayé. Ensuite chaque dossier vit sa vie
 * (examen, affectation, procédure, clôture). Les frais de dossier sont les frais d'étude du dossier :
 * jamais remboursés.
 */

/** Modèle du mandat groupé (document, ADR-044). */
export const GROUP_MANDATE_TEMPLATE = 'recovery_group_mandate';
/** Objet du mandat groupé chez document. */
export const filingSubject = (filingId: string) => ({ type: 'recovery_case_filing', id: filingId });

export interface FilingCaseView {
  record: RecoveryCaseRecord;
  due: number;
  /** Frais de dossier : figés au mandat, sinon estimés selon les règles publiées du jour. */
  fee: number;
  commissionSummary: string;
  /** Dossiers ouverts semblables hors du dépôt (R-SD-06), avant la signature. */
  duplicates: string[];
}

export interface FilingView {
  filing: CaseFilingRecord;
  status: FilingStatus;
  creditorName: string;
  cases: FilingCaseView[];
  feeTotal: number;
  feesFrozen: boolean;
  feeNotice: string;
}

/** Erreur d'un dossier du dépôt : son champ préfixé par sa place (`cases[2].claims[0]…`). */
function inCase<T>(index: number, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const field = typeof error.details.field === 'string' ? error.details.field : '';
    throw new AppError(error.kind, error.code, error.message, {
      ...error.details,
      field: field ? `cases[${index}].${field}` : `cases[${index}]`,
    });
  }
}

function requireFilingId(filingId: string): string {
  if (!UUID.test(filingId ?? '')) throw CaseErrors.filingNotFound();
  return filingId.toLowerCase();
}

/** Dépôt du créancier connecté, sinon introuvable ; un dépôt sans dossier n'existe plus. */
async function ownFiling(deps: CaseDeps, filingId: string): Promise<CaseFilingAggregate> {
  const creditor = creditorWriter();
  const aggregate = await deps.filings.find(requireFilingId(filingId));
  if (!aggregate || !sameHolder(aggregate.filing.creditor, creditor.holder) || aggregate.cases.length === 0) {
    throw CaseErrors.filingNotFound();
  }
  return aggregate;
}

function statusOf(aggregate: CaseFilingAggregate): FilingStatus {
  return filingStatus({
    mandate: aggregate.filing.mandate,
    paidAt: aggregate.filing.fee.paidAt,
    caseMandates: aggregate.cases.map((record) => record.mandate?.documentId ?? null),
  });
}

/** Règles publiées d'un objet, lues une fois pour tous les dossiers du dépôt. */
async function rulesOf(deps: CaseDeps, object: PricingObject): Promise<PricingRule[]> {
  return (await deps.rules.listByObject(object)).map((stored) => stored.rule);
}

function ruleFor(
  rules: readonly PricingRule[],
  object: PricingObject,
  record: RecoveryCaseRecord,
  now: Date,
): PricingRule | null {
  return resolveRule(
    rules,
    object,
    { offer: record.kind as PlanOffer, communeKey: record.communeKey, creditorId: record.creditor.id },
    now,
  );
}

/** Dossiers ouverts semblables hors du dépôt (R-SD-06), par dossier du dépôt. */
async function duplicatesByCase(
  deps: CaseDeps,
  aggregate: CaseFilingAggregate,
): Promise<Map<string, { id: string; number: string }[]>> {
  const own = new Set(aggregate.cases.map((record) => record.id));
  const result = new Map<string, { id: string; number: string }[]>();
  for (const record of aggregate.cases) {
    const similar = await deps.cases.findSimilarOpen(record.creditor, similarityProbe(record), record.id);
    result.set(
      record.id,
      similar.filter((item) => !own.has(item.id)).map(({ id, number }) => ({ id, number })),
    );
  }
  return result;
}

const numbersOf = (similar: readonly { number: string }[] | undefined) =>
  (similar ?? []).map((item) => item.number);

/**
 * Vue du dépôt : dossiers, frais de chacun (figés au mandat préparé, sinon estimés selon les règles
 * publiées : une règle absente donne 0, le mandat la réclamera) et total ; dossiers semblables
 * signalés tant que le mandat n'est pas signé.
 */
export async function filingView(
  deps: CaseDeps,
  aggregate: CaseFilingAggregate,
  now: Date,
): Promise<FilingView> {
  const status = statusOf(aggregate);
  const frozen = status !== 'draft';
  const [feeRules, commissionRules] = frozen
    ? [[], []]
    : await Promise.all([rulesOf(deps, 'case_fee'), rulesOf(deps, 'recovery_commission')]);
  const duplicates =
    status === 'draft' || status === 'pending_signature' ? await duplicatesByCase(deps, aggregate) : null;
  const names = await displayNames(deps.directory, [aggregate.filing.creditor], []);
  const cases = aggregate.cases.map((record): FilingCaseView => {
    const due = amountDue(record);
    if (frozen) {
      return {
        record,
        due,
        fee: record.fee.amount,
        commissionSummary: record.pricing?.commissionSummary ?? '',
        duplicates: numbersOf(duplicates?.get(record.id)),
      };
    }
    const feeRule = ruleFor(feeRules, 'case_fee', record, now);
    const commissionRule = ruleFor(commissionRules, 'recovery_commission', record, now);
    return {
      record,
      due,
      fee: feeRule ? caseFee(feeRule, due).amount : 0,
      commissionSummary: commissionRule ? describeCommission(commissionRule) : '',
      duplicates: numbersOf(duplicates?.get(record.id)),
    };
  });
  return {
    filing: aggregate.filing,
    status,
    creditorName: names.holder(aggregate.filing.creditor),
    cases,
    feeTotal: filingFeeTotal(cases.map((item) => item.fee)),
    feesFrozen: frozen,
    feeNotice: CASE_FEE_NOTICE,
  };
}

/**
 * Dépôt groupé (CreateCaseFiling) : 1 à 50 saisies, chacune contrôlée comme le formulaire d'un
 * dossier (`caseContentFrom`) et montant minimum ; chaque créance cite au moins une pièce, une pièce
 * ne sert qu'à un dossier du dépôt. Crée le dépôt et ses brouillons dans une seule écriture, pièces
 * rattachées chez file à leur dossier. Idempotent par (créancier, clé) : le rejeu de la même saisie
 * rend le même dépôt (`created: false`), une autre saisie avec la même clé est refusée.
 */
export class CreateCaseFilingUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(input: {
    idempotencyKey: string;
    cases: readonly CaseInputData[];
  }): Promise<{ view: FilingView; created: boolean }> {
    const creditor = creditorWriter();
    const now = this.deps.clock.now();
    const key = requireIdempotencyKey(input.idempotencyKey);
    if (input.cases.length < 1 || input.cases.length > MAX_FILING_CASES) {
      throw RecoveryErrors.invalid('cases', `De 1 à ${MAX_FILING_CASES} dossiers par dépôt.`);
    }
    const today = localDay(now);
    const { settings } = await loadSettings(this.deps.settings);
    const contents = input.cases.map((caseInput, index) =>
      inCase(index, () => {
        const content = caseContentFrom(caseInput, today, { requireClaimEvidence: true });
        requireMinimum(contentDue(content), settings);
        return content;
      }),
    );
    const owner = new Map<string, number>();
    contents.forEach((content, index) => {
      for (const fileId of [
        ...content.evidenceFileIds,
        ...(content.priorEffort.acknowledgmentFileId ? [content.priorEffort.acknowledgmentFileId] : []),
      ]) {
        const first = owner.get(fileId);
        if (first !== undefined && first !== index) {
          throw RecoveryErrors.invalid(
            `cases[${index}].evidenceFileIds`,
            `Cette pièce sert déjà au dossier n° ${first + 1} du dépôt : une pièce ne sert qu’à un dossier.`,
          );
        }
        owner.set(fileId, index);
      }
    });

    const replay = async (existing: CaseFilingAggregate) => {
      const same =
        existing.cases.length === contents.length &&
        existing.cases.every((record, index) => sameContent(record, contents[index]!));
      if (!same) throw RecoveryErrors.keyReused();
      return { view: await filingView(this.deps, existing, now), created: false };
    };
    const existing = await this.deps.filings.findByIdempotencyKey(creditor.holder, key);
    if (existing) return replay(existing);

    const filingId = stableId('recovery_case_filing', creditor.holder.type, creditor.holder.id, key);
    const preferences = await this.deps.preferences.get(creditor.holder);
    const drafts = await Promise.all(
      contents.map(async (content, index) => {
        const id = stableId('recovery_case', creditor.holder.type, creditor.holder.id, key, String(index));
        const ownedFiles = [
          ...content.evidenceFileIds,
          ...(content.priorEffort.acknowledgmentFileId ? [content.priorEffort.acknowledgmentFileId] : []),
        ];
        await attachFiles(this.deps.files, id, ownedFiles, creditor.userId);
        return this.draft(id, filingId, content, preferences, creditor, now);
      }),
    );
    const filing: CaseFilingRecord = {
      id: filingId,
      number: '',
      creditor: creditor.holder,
      createdBy: creditor.userId,
      source: 'form',
      importId: null,
      idempotencyKey: key,
      mandate: null,
      fee: { debitAttemptedAt: null, paidAt: null, debitTransactionId: null, total: 0 },
      createdAt: now,
      updatedAt: now,
      version: 0,
    };
    const created = await this.deps.filings.create(filing, drafts);
    if (created === 'duplicate') {
      const raced = await this.deps.filings.findByIdempotencyKey(creditor.holder, key);
      if (raced) return replay(raced);
      throw CaseErrors.concurrentUpdate('draft');
    }
    return { view: await filingView(this.deps, created, now), created: true };
  }

  private draft(
    id: string,
    filingId: string,
    content: CaseContent,
    preferences: Awaited<ReturnType<CaseDeps['preferences']['get']>>,
    creditor: ReturnType<typeof creditorWriter>,
    now: Date,
  ): { record: RecoveryCaseRecord; changes: CaseChanges } {
    const defaultScale = content.kind === 'b2b' ? preferences?.b2bScale : preferences?.b2cScale;
    const base = emptyCase({
      id,
      creditor: creditor.holder,
      createdBy: creditor.userId,
      source: 'form',
      importId: null,
      filingId,
      idempotencyKey: null,
      planScale: defaultScale ?? null,
      now,
    });
    const record: RecoveryCaseRecord = {
      ...withContent(base, content, () => this.deps.ids.next()),
      documents: content.evidenceFileIds.map((fileId, index) =>
        evidenceDocument(this.deps.ids, fileId, `Justificatif ${index + 1}`, creditor.userId, now),
      ),
    };
    const changes = noChanges();
    changes.evidence.push(
      evidenceEntry(this.deps.ids, record, now, creditorActor(creditor.userId), {
        action: 'case.created',
        kind: 'status_changed',
        summary:
          `Dossier créé dans un dépôt groupé (brouillon) : ${record.claims.length} créance(s), ` +
          `${record.debtors.length} débiteur(s), ${record.documents.length} pièce(s), montant dû ` +
          formatXof(amountDue(record)),
      }),
    );
    return { record, changes };
  }
}

/** Dépôt du créancier (GetCaseFiling) : dossiers, frais estimés ou figés, total. */
export class GetCaseFilingUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(input: { filingId: string }): Promise<FilingView> {
    const aggregate = await ownFiling(this.deps, input.filingId);
    return filingView(this.deps, aggregate, this.deps.clock.now());
  }
}

/** Variables du modèle `recovery_group_mandate` v1 (document) : jamais conservées par document. */
export function groupMandateVariables(
  filing: CaseFilingRecord,
  cases: readonly { record: RecoveryCaseRecord; fee: number; commissionRule: PricingRule }[],
  creditor: Parameters<typeof mandateCreditor>[0],
): Record<string, unknown> {
  return {
    filingReference: filing.number,
    creditor: mandateCreditor(creditor),
    cases: cases.map(({ record, fee, commissionRule }) => ({
      caseReference: record.number,
      ...mandateCase(record, fee, commissionRule),
    })),
    durationMonths: MANDATE_DURATION_MONTHS,
  };
}

/**
 * Mandat groupé (PrepareFilingMandate, R-SD-03) : sur un dépôt dont tous les dossiers sont des
 * brouillons complets (chaque créance prouvée par une pièce, montant minimum), dossiers semblables
 * confirmés (R-SD-06). Fige pour chaque dossier sa règle de frais et de commission (R-CO-02), produit
 * un seul mandat (modèle `recovery_group_mandate`) qui les liste et demande sa signature par un seul
 * code au créancier connecté. Rejouée sans changement, elle rend le même mandat ; après la
 * modification d'un dossier, un nouveau mandat est produit.
 */
export class PrepareFilingMandateUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(input: { filingId: string; duplicatesAcknowledged: boolean }): Promise<{
    view: FilingView;
    documentId: string;
    signatureRequestId: string;
  }> {
    const creditor = creditorWriter();
    const now = this.deps.clock.now();
    const aggregate = await ownFiling(this.deps, input.filingId);
    const { filing, cases } = aggregate;
    if (filing.fee.paidAt || filing.mandate?.signedAt) {
      throw CaseErrors.invalidTransition(statusOf(aggregate), 'Le mandat du dépôt est déjà signé.');
    }
    const { settings } = await loadSettings(this.deps.settings);
    cases.forEach((record, index) => {
      if (record.status !== 'draft') {
        throw CaseErrors.invalidTransition(
          record.status,
          `Le dossier ${record.number} du dépôt n’est plus un brouillon.`,
        );
      }
      inCase(index, () => {
        requireClaimsEvidence(record);
        requireMinimum(amountDue(record), settings);
      });
    });
    const duplicates = await duplicatesByCase(this.deps, aggregate);
    const flagged = cases.filter((record) => (duplicates.get(record.id) ?? []).length > 0);
    if (flagged.length > 0 && !input.duplicatesAcknowledged) {
      throw duplicatesError(
        flagged.flatMap((record) => duplicates.get(record.id)!),
        flagged.map((record) => ({
          caseId: record.id,
          caseNumber: record.number,
          duplicates: numbersOf(duplicates.get(record.id)),
        })),
      );
    }
    const [feeRules, commissionRules] = await Promise.all([
      rulesOf(this.deps, 'case_fee'),
      rulesOf(this.deps, 'recovery_commission'),
    ]);
    const priced = cases.map((record) => {
      const feeRule = ruleFor(feeRules, 'case_fee', record, now);
      if (!feeRule) throw RecoveryErrors.noApplicableRule('case_fee');
      const commissionRule = ruleFor(commissionRules, 'recovery_commission', record, now);
      if (!commissionRule) throw RecoveryErrors.noApplicableRule('recovery_commission');
      return { record, feeRule, commissionRule, fee: caseFee(feeRule, amountDue(record)).amount };
    });
    const total = filingFeeTotal(priced.map((item) => item.fee));

    const profile = await this.deps.creditorProfiles.profile(creditor);
    const variables = groupMandateVariables(filing, priced, profile);
    const digest = createHash('sha256').update(JSON.stringify(variables)).digest('hex').slice(0, 16);
    const document = await this.deps.documents.generate({
      template: GROUP_MANDATE_TEMPLATE,
      variables,
      subject: filingSubject(filing.id),
      ownerId: creditor.userId,
      idempotencyKey: `recovery:filing-mandate:${filing.id}:${digest}`,
    });
    if (
      filing.mandate?.documentId === document.id &&
      filing.mandate.signatureRequestId &&
      statusOf(aggregate) === 'pending_signature'
    ) {
      // Même mandat déjà demandé : le code se redemande à document (SendSignatureCode).
      return {
        view: await filingView(this.deps, aggregate, now),
        documentId: document.id,
        signatureRequestId: filing.mandate.signatureRequestId,
      };
    }
    const signature = await this.deps.documents.requestSignature({
      documentId: document.id,
      signer: { userId: creditor.userId, displayName: profile.representative ?? profile.name },
      notice: 'code',
      idempotencyKey: `recovery:filing-mandate-signature:${document.id}`,
    });
    const mandate = { documentId: document.id, signatureRequestId: signature.signatureId, signedAt: null };
    const writes = priced.map(({ record, feeRule, commissionRule, fee }) => {
      const next: RecoveryCaseRecord = {
        ...record,
        mandate,
        pricing: {
          feeRuleId: feeRule.id,
          feeRuleVersion: feeRule.version,
          commissionRuleId: commissionRule.id,
          commissionRuleVersion: commissionRule.version,
          commissionSummary: describeCommission(commissionRule),
          studyFeeRuleId: null,
          studyFeeRuleVersion: null,
        },
        fee: { ...record.fee, amount: fee, studyFee: 0 },
        lastActionAt: now,
        updatedAt: now,
      };
      const changes = noChanges();
      changes.evidence.push(
        evidenceEntry(this.deps.ids, next, now, creditorActor(creditor.userId), {
          action: 'mandate.prepared',
          kind: 'document',
          summary:
            `Mandat groupé ${document.number} du dépôt ${filing.number} préparé (${cases.length} ` +
            `dossier(s), ${formatXof(total)} au total), en attente de la signature du créancier ; frais ` +
            `d’étude de ce dossier ${formatXof(fee)}, non remboursables`,
          ref: { type: 'document', id: document.id },
        }),
      );
      return { record: next, changes };
    });
    const next: CaseFilingRecord = { ...filing, mandate, updatedAt: now };
    if ((await this.deps.filings.save(next, writes)) !== 'saved') throw CaseErrors.concurrentUpdate('draft');
    const saved: CaseFilingAggregate = {
      filing: { ...next, version: filing.version + 1 },
      cases: writes.map((write) => ({ ...write.record, version: write.record.version + 1 })),
    };
    return {
      view: await filingView(this.deps, saved, now),
      documentId: document.id,
      signatureRequestId: signature.signatureId,
    };
  }
}

/**
 * Paiement des frais d'un dépôt (PayFilingFee, R-SD-04) : un seul débit du portefeuille prépayé pour
 * la somme des frais figés de ses dossiers (frais d'étude, jamais remboursés), puis chaque dossier
 * part en examen. Mandat groupé non signé : RECOVERY_MANDATE_NOT_SIGNED ; solde insuffisant :
 * RECOVERY_INSUFFICIENT_FUNDS (montant manquant), à rejouer après recharge. La clé du débit est
 * propre au dépôt : un rejeu ne débite jamais deux fois.
 */
export class PayFilingFeeUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(input: { filingId: string; idempotencyKey: string }): Promise<FilingView> {
    const creditor = creditorWriter();
    const now = this.deps.clock.now();
    requireIdempotencyKey(input.idempotencyKey);
    const aggregate = await ownFiling(this.deps, input.filingId);
    if (aggregate.filing.fee.paidAt) return filingView(this.deps, aggregate, now);
    if (!aggregate.filing.mandate?.signedAt) throw CaseErrors.mandateNotSigned();
    const waiting = aggregate.cases.find((record) => record.status !== 'awaiting_fee');
    if (waiting) {
      throw CaseErrors.invalidTransition(
        waiting.status,
        `Le dossier ${waiting.number} du dépôt n’attend pas le paiement de ses frais.`,
      );
    }
    const { settings } = await loadSettings(this.deps.settings);
    const paid = await payFilingFee(this.deps, aggregate, settings, creditorActor(creditor.userId));
    return filingView(this.deps, paid, now);
  }
}

/**
 * Mandat groupé signé (`document.signature.completed`, modèle `recovery_group_mandate`) : si c'est le
 * mandat en cours du dépôt et que tous ses dossiers y renvoient encore, chaque dossier passe « frais à
 * payer », reçoit le PDF signé parmi ses pièces (même document pour tous) et la signature entre à son
 * journal de preuve, dans une seule écriture avec l'inbox. Un mandat remplacé, d'un autre modèle ou
 * d'un autre service est ignoré.
 */
export class RecordFilingSignatureUseCase {
  constructor(private readonly deps: CaseDeps) {}

  async execute(input: {
    eventId: string;
    documentId: string;
    template: string;
    producerService: string;
    subjectType: string;
    subjectId: string;
    signerUserId: string | null;
    signedAt: string;
  }): Promise<'recorded' | 'ignored' | 'duplicate'> {
    if (
      input.template !== GROUP_MANDATE_TEMPLATE ||
      input.producerService !== 'recovery' ||
      input.subjectType !== 'recovery_case_filing' ||
      !UUID.test(input.subjectId)
    ) {
      return 'ignored';
    }
    const parsed = new Date(input.signedAt);
    const signedAt = Number.isNaN(parsed.getTime()) ? this.deps.clock.now() : parsed;
    const actor = input.signerUserId
      ? creditorActor(input.signerUserId)
      : { type: 'creditor' as const, id: null };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const aggregate = await this.deps.filings.find(input.subjectId.toLowerCase());
      if (!aggregate) return 'ignored';
      const { filing, cases } = aggregate;
      const current =
        filing.mandate?.documentId === input.documentId &&
        filing.mandate.signedAt === null &&
        cases.length > 0 &&
        cases.every((record) => record.status === 'draft' && record.mandate?.documentId === input.documentId);
      if (!current) return 'ignored';
      const writes = cases.map((record) => {
        const state = unwrap(changeStatus(record, 'awaiting_fee'));
        const next: RecoveryCaseRecord = {
          ...record,
          status: state.status,
          mandate: { ...record.mandate!, signedAt },
          documents: [
            ...record.documents,
            {
              id: this.deps.ids.next(),
              kind: 'mandate',
              label: `Mandat de recouvrement groupé signé (dépôt ${filing.number})`,
              fileId: null,
              documentId: input.documentId,
              visibleToPartner: false,
              visibleToDebtor: false,
              addedBy: actor,
              addedAt: signedAt,
            },
          ],
          lastActionAt: signedAt,
          updatedAt: this.deps.clock.now(),
        };
        const changes = noChanges();
        changes.evidence.push(
          evidenceEntry(this.deps.ids, next, signedAt, actor, {
            action: 'mandate.signed',
            kind: 'document',
            summary:
              `Mandat groupé du dépôt ${filing.number} signé par le créancier (signature électronique ` +
              'par code, une seule pour tout le dépôt) ; frais de dossier à payer',
            ref: { type: 'document', id: input.documentId },
          }),
        );
        return { record: next, changes };
      });
      const next: CaseFilingRecord = {
        ...filing,
        mandate: { ...filing.mandate!, signedAt },
        updatedAt: this.deps.clock.now(),
      };
      const outcome = await this.deps.filings.save(next, writes, {
        inbox: { eventId: input.eventId, consumer: MANDATE_SIGNATURE_CONSUMER },
      });
      if (outcome === 'saved') return 'recorded';
      if (outcome === 'duplicate') return 'duplicate';
    }
    throw CaseErrors.concurrentUpdate('draft');
  }
}
