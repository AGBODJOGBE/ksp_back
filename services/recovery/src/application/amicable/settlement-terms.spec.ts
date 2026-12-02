import { activeCase, amicableWorld, asAgent } from '../testing/amicable-scenarios';
import { FILE_2 } from '../testing/case-scenarios';
import { rejection } from '../testing/fakes';
import { AmicableSettlementTerms } from './settlement-terms';

describe('remise payée par le lien du débiteur (R3 et R4)', () => {
  async function proposed() {
    const world = amicableWorld();
    const record = await activeCase(world, 'settle-case', {
      claims: [{ reference: 'F-88', amount: 500_000, dueDate: '2026-10-01', description: '' }],
      evidenceFileIds: [FILE_2],
      planScale: {
        acceptsPaymentPlan: true,
        maxDurationMonths: 12,
        minFirstPaymentBps: 1_000,
        firstPaymentWithinDays: 15,
        minInstallment: 25_000,
        maxDiscountBps: 1_000,
      },
    });
    const settlement = await asAgent(world, () =>
      world.useCases.proposeSettlement.execute({
        caseId: record.id,
        idempotencyKey: 'settle-0001',
        payNow: 450_000,
        validUntil: '2026-11-25',
        note: '',
      }),
    );
    const terms = new AmicableSettlementTerms(world.deps);
    const payable = (caseId: string, instant: string) =>
      terms.payable({ caseId, settlementId: settlement.id, at: new Date(instant) });
    return { world, record, settlement, payable };
  }

  it('payable jusqu’à la fin de sa date, au dû de la proposition', async () => {
    const { record, payable } = await proposed();
    // 22 h 30 au Bénin le 25 : encore valable ; le 26 au matin : expirée.
    expect(await payable(record.id, '2026-11-25T21:30:00.000Z')).toMatchObject({
      caseId: record.id,
      payNow: 450_000,
    });
    expect(await payable(record.id, '2026-11-26T08:00:00.000Z')).toBeNull();
    expect(await payable('0192f1c4-0000-7000-8000-0000000000ff', '2026-11-25T09:00:00.000Z')).toBeNull();
  });

  it('dû changé depuis la proposition (paiement reçu entre-temps) : plus payable (défaut 4)', async () => {
    const { world, record, payable } = await proposed();
    // 500 000 dus à la proposition (450 000 contre l'abandon de 50 000) ; 20 000 reçus depuis.
    world.deps.cases.cases.get(record.id)!.paid += 20_000;
    expect(await payable(record.id, '2026-11-25T09:00:00.000Z')).toBeNull();
  });

  it('même clé, autre saisie : RECOVERY_IDEMPOTENCY_KEY_REUSED ; même saisie : la même remise (S6)', async () => {
    const { world, record, settlement } = await proposed();
    const propose = (payNow: number, note = '') =>
      asAgent(world, () =>
        world.useCases.proposeSettlement.execute({
          caseId: record.id,
          idempotencyKey: 'settle-0001',
          payNow,
          validUntil: '2026-11-25',
          note,
        }),
      );
    expect((await propose(450_000)).id).toBe(settlement.id);
    expect(await rejection(propose(400_000))).toMatchObject({ code: 'RECOVERY_IDEMPOTENCY_KEY_REUSED' });
    expect(await rejection(propose(450_000, 'Autre note'))).toMatchObject({
      code: 'RECOVERY_IDEMPOTENCY_KEY_REUSED',
    });
  });
});
