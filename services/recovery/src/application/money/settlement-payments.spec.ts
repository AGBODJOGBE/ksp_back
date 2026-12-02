import { type RecoveryCaseRecord } from '../cases/ports';
import { SUPERVISOR_ID } from '../testing/case-scenarios';
import { asCreditor, asStaff, rejection } from '../testing/fakes';
import {
  activeCase,
  asFinance,
  debtorScope,
  FINANCE_A,
  FINANCE_B,
  moneyWorld,
  type MoneyWorld,
  payLink,
} from '../testing/money-scenarios';

/**
 * Revue de l'argent du 2026-12-02 : remise payée (exécutée avec l'encaissement, montant réellement
 * abandonné, minimum de commission, trop-perçu après l'accord), validation et refus simultanés d'un
 * paiement hors ligne, rejeu d'un paiement direct avec une autre saisie.
 */

/** Remise de 10 % au plus permise par le créancier : 700 000 FCFA tout de suite contre 750 000 dus. */
const SCALE = {
  acceptsPaymentPlan: true,
  maxDurationMonths: 12,
  minFirstPaymentBps: 1_000,
  firstPaymentWithinDays: 15,
  minInstallment: 25_000,
  maxDiscountBps: 1_000,
};
const FINANCE_C = '0192f1c4-0000-7000-8000-00000000f0c3';

describe('remise payée par le lien du débiteur (défauts 4, 5, 6)', () => {
  let world: MoneyWorld;
  let record: RecoveryCaseRecord;
  let settlementId: string;

  beforeEach(async () => {
    world = moneyWorld();
    record = await activeCase(world, 'case-key-settle', { planScale: SCALE });
    const settlement = await asStaff(SUPERVISOR_ID, ['recovery_supervisor'], () =>
      world.useCases.proposeSettlement.execute({
        caseId: record.id,
        idempotencyKey: 'settle-key-0001',
        payNow: 700_000,
        validUntil: '2026-11-30',
        note: '',
      }),
    );
    settlementId = settlement.id;
  });

  const requestLink = (key: string, amount: number | null, settlement = '') =>
    world.useCases.createDebtorPayment.execute({
      ...debtorScope(record),
      idempotencyKey: key,
      amount,
      settlementId: settlement,
    });
  const current = async () => (await world.deps.cases.find(record.id))!;
  const eventsOf = (type: string) => world.deps.cases.events.filter((event) => event.type === type);
  const settlementRow = () => world.deps.amicable.settlement(settlementId);

  it('dû en baisse entre le lien et le paiement : seul le reste réel est abandonné (défaut 4)', async () => {
    await requestLink('pay-settle-0001', null, settlementId);
    // 20 000 FCFA reçus en espèces avant le paiement du lien : 730 000 dus.
    const offline = await asFinance(FINANCE_A, () =>
      world.useCases.recordOfflinePayment.execute({
        caseId: record.id,
        idempotencyKey: 'offline-key-01',
        source: 'cash',
        amount: 20_000,
        receivedOn: '2026-11-19',
        reference: 'CAISSE-0042',
        proofFileId: '',
      }),
    );
    await asFinance(FINANCE_B, () =>
      world.useCases.approveOfflinePayment.execute({ offlinePaymentId: offline.payment.id }),
    );
    await payLink(world, record);
    // Avant la revue : 50 000 abandonnés (montant figé à la proposition) au lieu de 30 000.
    expect(await settlementRow()).toMatchObject({ status: 'executed', waived: 30_000 });
    expect(await current()).toMatchObject({ status: 'closed', closureReason: 'settlement_executed' });
    const certificate = world.documents.generated.get(`recovery:settlement-certificate:${record.id}`)!;
    expect(certificate.variables).toMatchObject({ closure: 'settlement_executed', waivedAmount: 30_000 });
    expect(eventsOf('recovery.payment.collected').at(-1)!.payload).toMatchObject({
      amountDueAfter: { amount: 0, currency: 'XOF' },
    });
  });

  it('lien de remise refusé si le dû a changé depuis la proposition (défaut 4)', async () => {
    const offline = await asFinance(FINANCE_A, () =>
      world.useCases.recordOfflinePayment.execute({
        caseId: record.id,
        idempotencyKey: 'offline-key-01',
        source: 'cash',
        amount: 20_000,
        receivedOn: '2026-11-19',
        reference: 'CAISSE-0042',
        proofFileId: '',
      }),
    );
    await asFinance(FINANCE_B, () =>
      world.useCases.approveOfflinePayment.execute({ offlinePaymentId: offline.payment.id }),
    );
    // Avant la revue : lien de 700 000 accepté sur 730 000 dus, 30 000 abandonnés sans accord.
    expect(await rejection(requestLink('pay-settle-0001', null, settlementId))).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      details: { field: 'settlementId' },
    });
  });

  it('encaissement après la clôture « accord exécuté » : tout en trop-perçu, sans commission (défaut 4)', async () => {
    await requestLink('pay-plain-0001', 100_000);
    const revokedLater = [...world.money.paymentRequests.values()].find((r) => r.status === 'active')!;
    await requestLink('pay-settle-0001', null, settlementId); // remplace le premier lien
    await payLink(world, record);
    expect(await current()).toMatchObject({ status: 'closed', closureReason: 'settlement_executed' });
    // Le premier lien, révoqué, est payé quand même : 100 000 reçus sur un dossier soldé par l'accord.
    expect(
      await world.useCases.recordLinkPayment.execute({
        eventId: '0192f1c4-0000-7000-8e00-0000000aaa01',
        paymentId: '0192f1c4-0000-7000-8f00-0000000aaa01',
        subjectType: 'recovery_payment_request',
        subjectId: revokedLater.id,
        amount: 100_000,
        providerReference: 'FEDA-LATE',
        paidAt: '2026-11-21T10:00:00.000Z',
      }),
    ).toBe('recorded');
    const late = [...world.money.collectionsById.values()].find((c) => c.gross === 100_000)!;
    // Avant la revue : 50 000 imputés sur le dû brut et commissionnés (5 000), 50 000 en trop-perçu.
    expect(late).toMatchObject({ overpaid: 100_000, allocatedPrincipal: 0, commission: 0, net: 0 });
    expect((await current()).paid).toBe(700_000);
  });

  it('remise qui clôt le dossier : minimum de commission complété (défaut 5)', async () => {
    world.deps.rules.rules.get(record.pricing!.commissionRuleId)!.rule.bounds.minimum = 80_000;
    await requestLink('pay-settle-0001', null, settlementId);
    await payLink(world, record);
    const [collection] = [...world.money.collectionsById.values()];
    // 10 % de 700 000 = 70 000, complétés jusqu'au minimum de 80 000 par l'encaissement qui clôt.
    expect(collection).toMatchObject({ gross: 700_000, commission: 80_000, net: 620_000 });
    expect(await current()).toMatchObject({ status: 'closed', closureReason: 'settlement_executed' });
  });

  it('remise payée : exécutée et dossier clos dans la transaction de l’encaissement (défaut 6)', async () => {
    await requestLink('pay-settle-0001', null, settlementId);
    // Toute écriture du dossier après l'encaissement échoue (clôture séparée d'avant la revue).
    const commit = world.money.commit.bind(world.money);
    let calls = 0;
    world.money.commit = async (...args: Parameters<typeof commit>) =>
      (calls += 1) === 2 ? 'stale' : commit(...args);
    expect(await payLink(world, record)).toBe('recorded');
    expect(await settlementRow()).toMatchObject({ status: 'executed', waived: 50_000 });
    expect(await current()).toMatchObject({ status: 'closed', closureReason: 'settlement_executed' });
    expect(eventsOf('recovery.case.closed')).toHaveLength(1);
  });
});

describe('paiement hors ligne : validation et refus simultanés (défaut 8)', () => {
  let world: MoneyWorld;
  let record: RecoveryCaseRecord;

  beforeEach(async () => {
    world = moneyWorld();
    record = await activeCase(world);
  });

  /** Saisie de 50 000 FCFA, et sa copie lue « en attente » par la seconde personne. */
  async function pendingRead() {
    const recorded = await asFinance(FINANCE_A, () =>
      world.useCases.recordOfflinePayment.execute({
        caseId: record.id,
        idempotencyKey: 'offline-key-01',
        source: 'cash',
        amount: 50_000,
        receivedOn: '2026-11-19',
        reference: 'CAISSE-0042',
        proofFileId: '',
      }),
    );
    const id = recorded.payment.id;
    const snapshot = structuredClone(world.money.offlinePayments.get(id)!);
    const read = world.money.offlinePayment.bind(world.money);
    const staleOnce = () => {
      let stale = true;
      world.money.offlinePayment = async (paymentId: string) => {
        if (!stale) return read(paymentId);
        stale = false;
        return structuredClone(snapshot);
      };
    };
    return { id, staleOnce };
  }

  it('refus écrit pendant une validation : la validation est refusée, aucun encaissement', async () => {
    const { id, staleOnce } = await pendingRead();
    await asFinance(FINANCE_B, () =>
      world.useCases.rejectOfflinePayment.execute({ offlinePaymentId: id, reason: 'Bordereau introuvable' }),
    );
    staleOnce(); // la validation a lu la saisie avant le refus
    expect(
      await rejection(
        asFinance(FINANCE_C, () => world.useCases.approveOfflinePayment.execute({ offlinePaymentId: id })),
      ),
    ).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION' });
    // Avant la revue : saisie réécrite « validée » et 50 000 FCFA encaissés malgré le refus.
    expect(world.money.offlinePayments.get(id)).toMatchObject({ status: 'rejected', reviewedBy: FINANCE_B });
    expect(world.money.collectionsById.size).toBe(0);
  });

  it('validation écrite pendant un refus : le refus est refusé, l’encaissement reste', async () => {
    const { id, staleOnce } = await pendingRead();
    await asFinance(FINANCE_B, () => world.useCases.approveOfflinePayment.execute({ offlinePaymentId: id }));
    staleOnce();
    expect(
      await rejection(
        asFinance(FINANCE_C, () =>
          world.useCases.rejectOfflinePayment.execute({ offlinePaymentId: id, reason: 'Doublon' }),
        ),
      ),
    ).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION' });
    // Avant la revue : saisie réécrite « refusée » alors que l'encaissement est enregistré.
    expect(world.money.offlinePayments.get(id)).toMatchObject({ status: 'approved', reviewedBy: FINANCE_B });
    expect(world.money.collectionsById.size).toBe(1);
  });
});

describe('paiement direct : rejeu de la même clé (S6)', () => {
  it('même clé, autre saisie : RECOVERY_IDEMPOTENCY_KEY_REUSED ; même saisie : le même encaissement', async () => {
    const world = moneyWorld();
    const record = await activeCase(world);
    const declare = (amount: number, receivedOn = '2026-11-18', note = 'Remis en main propre') =>
      asCreditor(() =>
        world.useCases.declareDirectPayment.execute({
          caseId: record.id,
          idempotencyKey: 'direct-key-01',
          amount,
          receivedOn,
          note,
          proofFileId: '',
        }),
      );
    const first = await declare(50_000);
    expect((await declare(50_000)).collection.id).toBe(first.collection.id);
    // Avant la revue : le premier encaissement (50 000) rendu en silence.
    expect(await rejection(declare(60_000))).toMatchObject({ code: 'RECOVERY_IDEMPOTENCY_KEY_REUSED' });
    expect(await rejection(declare(50_000, '2026-11-17'))).toMatchObject({
      code: 'RECOVERY_IDEMPOTENCY_KEY_REUSED',
    });
    expect(await rejection(declare(50_000, '2026-11-18', 'Autre note'))).toMatchObject({
      code: 'RECOVERY_IDEMPOTENCY_KEY_REUSED',
    });
    expect(world.money.collectionsById.size).toBe(1);
  });
});
