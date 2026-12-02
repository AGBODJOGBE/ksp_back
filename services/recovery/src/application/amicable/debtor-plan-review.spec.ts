import {
  activeCase,
  type AmicableWorld,
  amicableWorld,
  asAgent,
  asStaffNow,
  asSupervisor,
  at,
  caseOf,
  eventsOf,
} from '../testing/amicable-scenarios';
import { FILE_2, OTHER_AGENT_ID } from '../testing/case-scenarios';
import { rejection } from '../testing/fakes';
import { type PlanRecord, type SettlementRecord } from './amicable.ports';
import { planAwaiting } from './amicable-rules';

/** 750 000 FCFA : 75 000 le 30 novembre, puis 5 mensualités de 135 000 (dans le barème B2B). */
const IN_SCALE = { firstAmount: 75_000, firstDueDate: '2026-11-30', rhythm: 'monthly', installmentsCount: 5 };
/** Premier versement sous les 10 % du barème : hors barème. */
const OFF_SCALE = { ...IN_SCALE, firstAmount: 30_000 };
/** Contre-proposition du chargé, dans le barème : 100 000 le 1er décembre, puis 5 mensualités. */
const COUNTER = { firstAmount: 100_000, firstDueDate: '2026-12-01', rhythm: 'monthly', installmentsCount: 5 };

/**
 * Proposition d'échéancier du débiteur toujours validée par le chargé (décision du 2026-12-01) :
 * attente dans « Ma journée », validation, refus motivé, contre-proposition, et ce que le débiteur en
 * voit dans son espace.
 */
describe('proposition du débiteur examinée par le chargé (ReviewDebtorPaymentPlan)', () => {
  let world: AmicableWorld;
  let caseId: string;
  let debtorId: string;

  beforeEach(async () => {
    world = amicableWorld();
    const record = await activeCase(world);
    caseId = record.id;
    debtorId = record.debtors[0]!.id;
  });

  const propose = (terms = IN_SCALE, key = 'plan-key-0001') =>
    world.useCases.proposeDebtorPaymentPlan.execute({
      caseId,
      debtorId,
      idempotencyKey: key,
      terms,
      message: 'Je peux payer chaque mois',
    });

  const review = (
    plan: PlanRecord,
    decision: string,
    extra: { reason?: string; terms?: typeof IN_SCALE; key?: string; note?: string } = {},
    as: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => asAgent(world, fn),
  ) =>
    as(() =>
      world.useCases.reviewDebtorPaymentPlan.execute({
        planId: plan.id,
        decision,
        reason: extra.reason ?? '',
        terms: extra.terms ?? null,
        note: extra.note ?? '',
        idempotencyKey: extra.key ?? 'review-key-0001',
      }),
    );

  /** Situation du débiteur dans son espace (GetDebtorCase complétée de la procédure amiable). */
  const debtorView = async () => {
    const scope = { caseId, debtorId };
    return world.useCases.addDebtorProcedure.execute(
      await world.useCases.getDebtorCase.execute(scope),
      scope,
    );
  };

  const messages = (purpose: string) =>
    [...world.store.messages.values()].filter((message) => message.purpose === purpose);

  it('dans le barème : attend le chargé (« Ma journée »), « en attente de validation » pour le débiteur', async () => {
    const plan = await propose();
    expect(plan).toMatchObject({ status: 'proposed', awaitingAgent: true, documentId: null, debtorId });
    expect(planAwaiting(plan)).toBe('agent');
    const planSignatures = () =>
      [...world.documents.signatures.keys()].filter((key) => key.startsWith('recovery:plan-signature:'));
    expect(planSignatures()).toEqual([]);
    const queue = await asAgent(world, () => world.useCases.getMyWorkQueue.execute({ day: '' }));
    expect(queue.map((item) => [item.kind, item.summary.summary.id])).toEqual([['plan_to_validate', caseId]]);
    // Un autre chargé ne la voit pas ; un superviseur non plus (le dossier a son chargé).
    expect(
      await asStaffNow(world, OTHER_AGENT_ID, ['recovery_agent'], () =>
        world.useCases.getMyWorkQueue.execute({ day: '' }),
      ),
    ).toEqual([]);
    const view = await debtorView();
    expect(view.plan).toMatchObject({ id: plan.id, status: 'proposed', awaitingAgent: true });
    expect(evidenceOf('plan.proposed')[0]!.summary).toContain(
      'en attente de validation par le chargé du dossier',
    );
  });

  it('validée par le chargé, dans le barème : le protocole part à la signature du débiteur', async () => {
    const plan = await propose();
    const validated = await review(plan, 'approve', { note: 'Revenus vérifiés au téléphone' });
    expect(validated).toMatchObject({ status: 'proposed', awaitingAgent: false, signatureRound: 1 });
    expect(planAwaiting(validated)).toBe('debtor_signature');
    expect(world.documents.signatures.get(`recovery:plan-signature:${validated.documentId}`)).toBeDefined();
    expect(evidenceOf('plan.validated')[0]!.summary).toBe(
      'Proposition d’échéancier du débiteur de 750 000 FCFA validée par le chargé : dans le barème, ' +
        'protocole envoyé à la signature du débiteur',
    );
    // La note du chargé reste interne.
    expect(evidenceOf('note.added')).toEqual([
      expect.objectContaining({ summary: 'Revenus vérifiés au téléphone', internal: true }),
    ]);
    expect(world.deps.cases.audit.at(-1)).toMatchObject({ action: 'plan.debtor_approve' });
    // Rejouée : l'échéancier tel quel ; un refus ensuite est impossible.
    expect(await review(plan, 'approve')).toMatchObject({ id: plan.id, documentId: validated.documentId });
    expect(await rejection(review(plan, 'reject', { reason: 'Trop long' }))).toMatchObject({
      code: 'RECOVERY_INVALID_TRANSITION',
    });
    expect((await debtorView()).plan).toMatchObject({ id: plan.id, documentId: validated.documentId });
  });

  it('validée hors barème : par le chargé, puis le superviseur ; par un superviseur, droit au créancier', async () => {
    const plan = await propose(OFF_SCALE);
    const byAgent = await review(plan, 'approve');
    expect(planAwaiting(byAgent)).toBe('supervisor');
    expect(evidenceOf('plan.validated')[0]!.summary).toContain('hors barème, à valider par le superviseur');

    const other = await propose(OFF_SCALE, 'plan-key-0002');
    const bySupervisor = await review(other, 'approve', { key: 'review-key-0002' }, (fn) =>
      asSupervisor(world, fn),
    );
    expect(bySupervisor).toMatchObject({ status: 'pending_creditor', reviewedBy: expect.any(String) });
    expect(eventsOf(world, 'recovery.decision.requested').at(-1)!.payload).toMatchObject({
      kind: 'plan_off_scale',
    });
    // La première, remplacée par la seconde proposition du débiteur, est refusée.
    expect(world.store.planRows.get(plan.id)!.status).toBe('rejected');
  });

  it('refusée avec un motif : le débiteur est prévenu par message avec son lien, le motif dans son espace', async () => {
    const plan = await propose();
    expect(await rejection(review(plan, 'reject'))).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      details: { field: 'reason' },
    });
    const rejected = await review(plan, 'reject', {
      reason: 'Le premier versement doit être d’au moins 100 000 FCFA.',
    });
    expect(rejected).toMatchObject({
      status: 'rejected',
      awaitingAgent: false,
      rejectionReason: 'Le premier versement doit être d’au moins 100 000 FCFA.',
    });
    // Le journal de preuve ne reprend pas le motif : il est montré au débiteur seulement.
    expect(evidenceOf('plan.rejected')[0]!.summary).not.toContain('100 000');
    expect(messages('plan_rejected')).toEqual([
      expect.objectContaining({ message: 'plan_rejected', debtorId, refId: plan.id, variables: {} }),
    ]);
    expect(await world.useCases.watchAmicable.execute()).toMatchObject({ messagesSent: 2 });
    const sent = world.notifier.sent.find((message) => message.message === 'plan_rejected')!;
    expect(sent.variables).toMatchObject({
      case_number: 'RC-000001',
      link: expect.stringMatching(/^https:\/\/ksp\.bj\/recouvrement\/[A-Za-z0-9_-]{43}$/),
    });
    expect(JSON.stringify(sent.variables)).not.toContain('100 000');
    expect(await review(plan, 'reject', { reason: 'Autre motif' })).toMatchObject({ status: 'rejected' });
    expect((await debtorView()).plan).toMatchObject({
      id: plan.id,
      status: 'rejected',
      rejectionReason: 'Le premier versement doit être d’au moins 100 000 FCFA.',
    });
    // Le débiteur peut proposer de nouveau.
    await expect(propose(IN_SCALE, 'plan-key-0003')).resolves.toMatchObject({ awaitingAgent: true });
  });

  it('contre-proposition dans le barème : la proposition du débiteur est remplacée, le protocole part', async () => {
    const plan = await propose(OFF_SCALE);
    const counter = await review(plan, 'counter_propose', { terms: COUNTER });
    expect(counter).toMatchObject({
      status: 'proposed',
      proposedBy: { type: 'agent' },
      counterProposalOf: plan.id,
      debtorId,
      awaitingAgent: false,
      withinScale: true,
      signatureRound: 1,
    });
    expect(planAwaiting(counter)).toBe('debtor_signature');
    expect(world.store.planRows.get(plan.id)).toMatchObject({ status: 'cancelled', awaitingAgent: false });
    expect(messages('plan_countered')).toEqual([
      expect.objectContaining({
        refId: counter.id,
        debtorId,
        variables: { total: '750 000 FCFA', installments: '6', first_due_on: '1 décembre 2026' },
      }),
    ]);
    expect(evidenceOf('plan.counter_proposed')[0]!.summary).toContain(
      'Contre-proposition du chargé à la proposition du débiteur',
    );
    expect(world.deps.cases.audit.at(-1)).toMatchObject({
      action: 'plan.debtor_counter_propose',
      details: expect.objectContaining({ planId: plan.id, counterId: counter.id }),
    });
    // Rejouée avec la même clé : la même contre-proposition, rien de plus.
    expect(await review(plan, 'counter_propose', { terms: COUNTER })).toMatchObject({ id: counter.id });
    expect(messages('plan_countered')).toHaveLength(1);
    await world.useCases.watchAmicable.execute();
    expect(
      world.notifier.sent.find((message) => message.message === 'plan_countered')!.variables,
    ).toMatchObject({ total: '750 000 FCFA', link: expect.stringContaining('https://ksp.bj/recouvrement/') });
    expect((await debtorView()).plan).toMatchObject({ id: counter.id, counterProposalOf: plan.id });
  });

  it('contre-proposition hors barème : superviseur puis créancier, débiteur prévenu', async () => {
    const plan = await propose();
    const counter = await review(plan, 'counter_propose', { terms: OFF_SCALE });
    expect(counter).toMatchObject({ withinScale: false, documentId: null, counterProposalOf: plan.id });
    expect(planAwaiting(counter)).toBe('supervisor');
    expect(messages('plan_countered')).toHaveLength(1);
    const queue = await asSupervisor(world, () => world.useCases.getMyWorkQueue.execute({ day: '' }));
    expect(queue.map((item) => item.kind)).toEqual(['plan_to_validate']);
    const approved = await asSupervisor(world, () =>
      world.useCases.approvePaymentPlan.execute({ planId: counter.id, decision: 'approve', note: '' }),
    );
    expect(approved.status).toBe('pending_creditor');
  });

  it('droits : chargé d’un autre dossier, finance, proposition du chargé, décision inconnue', async () => {
    const plan = await propose();
    expect(
      await rejection(
        review(plan, 'approve', {}, (fn) => asStaffNow(world, OTHER_AGENT_ID, ['recovery_agent'], fn)),
      ),
    ).toMatchObject({ code: 'RECOVERY_CASE_NOT_FOUND' });
    expect(
      await rejection(
        review(plan, 'approve', {}, (fn) => asStaffNow(world, OTHER_AGENT_ID, ['finance_officer'], fn)),
      ),
    ).toMatchObject({ code: 'AUTH_FORBIDDEN' });
    expect(await rejection(review(plan, 'maybe'))).toMatchObject({ details: { field: 'decision' } });
    expect(await rejection(review(plan, 'counter_propose'))).toMatchObject({ details: { field: 'terms' } });
    const agentPlan = await asAgent(world, () =>
      world.useCases.proposePaymentPlan.execute({
        caseId,
        idempotencyKey: 'plan-agent-0001',
        terms: OFF_SCALE,
        note: '',
      }),
    );
    expect(await rejection(review(agentPlan, 'approve'))).toMatchObject({
      code: 'RECOVERY_INVALID_TRANSITION',
    });
  });

  it('espace du débiteur : remise offerte encore valable, montant abandonné d’une remise exécutée', async () => {
    const offered: SettlementRecord = {
      id: '0192f1c4-0000-7000-8000-0000000ab001',
      caseId,
      payNow: 600_000,
      waived: 150_000,
      discountBps: 2000,
      validUntil: '2026-11-30',
      status: 'accepted',
      withinScale: false,
      proposedBy: 'agent',
      note: null,
      createdAt: world.deps.clock.current,
      answeredAt: world.deps.clock.current,
    };
    world.store.settlementRows.set(offered.id, offered);
    world.store.settlementRows.set('0192f1c4-0000-7000-8000-0000000ab002', {
      ...offered,
      id: '0192f1c4-0000-7000-8000-0000000ab002',
      status: 'pending_creditor',
    });
    let view = await debtorView();
    expect(view.settlementOffer).toMatchObject({ id: offered.id, payNow: 600_000 });
    expect(view.amounts).toMatchObject({ waived: 0, due: 750_000 });
    expect(view.plan).toBeNull();

    at(world, '2026-12-01T09:00:00.000Z');
    expect((await debtorView()).settlementOffer).toBeNull();

    // Remise payée : dossier clos, le reste abandonné n'est plus dû.
    world.store.settlementRows.set(offered.id, { ...offered, status: 'executed' });
    const record = caseOf(world, caseId);
    record.paid = 600_000;
    view = await debtorView();
    expect(view.amounts).toMatchObject({ paid: 600_000, waived: 150_000, due: 0 });
    expect(view.settlementOffer).toBeNull();
  });

  function evidenceOf(action: string) {
    return world.deps.cases.evidence.filter((entry) => entry.caseId === caseId && entry.action === action);
  }
});

describe('lien du débiteur remplacé à la demande du chargé (RenewDebtorLink)', () => {
  let world: AmicableWorld;
  let caseId: string;
  let debtorId: string;

  beforeEach(async () => {
    world = amicableWorld();
    const record = await activeCase(world, 'case-key-0001', { evidenceFileIds: [FILE_2] });
    caseId = record.id;
    debtorId = record.debtors[0]!.id;
  });

  const renew = (
    as = <T>(fn: () => Promise<T>) => asAgent(world, fn),
    input: Partial<{ debtorId: string }> = {},
  ) =>
    as(() =>
      world.useCases.renewDebtorLink.execute({
        caseId,
        debtorId: input.debtorId ?? debtorId,
        reason: 'Le débiteur a transmis son lien par erreur',
      }),
    );

  it('l’ancien lien et ses sessions révoqués ; le message suivant porte le nouveau', async () => {
    await world.useCases.watchAmicable.execute();
    const firstLink = world.notifier.sent[0]!.variables['link']!;
    const renewed = await renew();
    expect(renewed).toEqual({ debtorId, renewedAt: world.deps.clock.current, previousRevoked: true });
    expect(world.deps.debtorAccess.journal.events.at(-1)).toMatchObject({
      actorType: 'agent',
      action: 'debtor_link_issued',
      summary: expect.stringContaining('à la demande du chargé : Le débiteur a transmis son lien par erreur'),
    });
    expect(world.deps.audit.entries.at(-1)).toMatchObject({
      action: 'debtor_link.renewed',
      details: expect.objectContaining({ debtorId, previousRevoked: true }),
    });
    await asAgent(world, () =>
      world.useCases.sendDebtorMessage.execute({
        caseId,
        idempotencyKey: 'message-0001',
        debtorId,
        template: 'reminder',
        channel: '',
      }),
    );
    const nextLink = world.notifier.sent.at(-1)!.variables['link']!;
    expect(nextLink).not.toBe(firstLink);
    const token = (url: string) => url.split('/').at(-1)!;
    expect((await rejection(world.useCases.openDebtorAccess.execute({ token: token(firstLink) }))).code).toBe(
      'RECOVERY_DEBTOR_LINK_INVALID',
    );
    await expect(world.useCases.openDebtorAccess.execute({ token: token(nextLink) })).resolves.toBeDefined();
  });

  it('chargé d’un autre dossier, finance, débiteur inconnu, dossier clos : refusés', async () => {
    expect(
      await rejection(renew((fn) => asStaffNow(world, OTHER_AGENT_ID, ['recovery_agent'], fn))),
    ).toMatchObject({ code: 'RECOVERY_CASE_NOT_FOUND' });
    expect(
      await rejection(renew((fn) => asStaffNow(world, OTHER_AGENT_ID, ['finance_officer'], fn))),
    ).toMatchObject({ code: 'AUTH_FORBIDDEN' });
    expect(
      await rejection(renew(undefined, { debtorId: '0192f1c4-0000-7000-8000-0000000deb99' })),
    ).toMatchObject({ code: 'RECOVERY_CASE_NOT_FOUND' });
    await expect(renew((fn) => asSupervisor(world, fn))).resolves.toMatchObject({ previousRevoked: false });
    caseOf(world, caseId).status = 'closed';
    expect(await rejection(renew())).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION' });
  });
});
