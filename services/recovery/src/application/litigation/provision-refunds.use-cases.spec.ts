import { asStaffNow } from '../testing/amicable-scenarios';
import { asCreditor, rejection } from '../testing/fakes';
import {
  ACT_FILE,
  asLegal,
  asPartner,
  BAILIFF_USER_ID,
  caseWithBailiff,
  LEGAL_OFFICER_ID,
  litigationWorld,
  type LitigationWorld,
} from '../testing/litigation-scenarios';

const FINANCE_ID = '0192f1c4-0000-7000-8000-00000000f0a1';
const SUPER_ADMIN_ID = '0192f1c4-0000-7000-8000-00000000ad09';

const asFinance = <T>(world: LitigationWorld, fn: () => Promise<T>) =>
  asStaffNow(world, FINANCE_ID, ['finance_officer'], fn);

function refund(
  world: LitigationWorld,
  caseId: string,
  change: Partial<{
    idempotencyKey: string;
    amount: number | null;
    refundedOn: string;
    reference: string;
  }> = {},
) {
  return world.useCases.recordProvisionRefund.execute({
    caseId,
    idempotencyKey: 'provision-refund-0001',
    amount: 10_000,
    reference: 'VIR-2026-0311',
    refundedOn: '2026-12-07',
    note: 'Virement au compte du créancier',
    ...change,
  });
}

/**
 * Dossier à l'étape huissier (provision de 60 000 FCFA), sommation de 35 000 FCFA enregistrée par
 * l'huissier, puis dossier arrêté par le créancier : reste de 25 000 FCFA à rendre.
 */
async function closedCaseWithRemainder(world: LitigationWorld) {
  const { record, assignment } = await caseWithBailiff(world);
  await asPartner(BAILIFF_USER_ID, () =>
    world.useCases.recordLegalAct.execute({
      assignmentId: assignment.assignment.id,
      idempotencyKey: 'act-key-0001',
      type: 'summons_to_pay',
      actDate: '2026-12-07',
      cost: 35_000,
      fileId: ACT_FILE,
      note: '',
      nextStepDate: '',
    }),
  );
  return record;
}

const stop = (world: LitigationWorld, caseId: string) =>
  asCreditor(() => world.useCases.stopCase.execute({ caseId, reason: 'Accord trouvé avec le débiteur' }));

describe('reste des provisions rendu par la finance (ADR-060, point 10)', () => {
  it('trace le remboursement au plus le reste, marque la provision rendue, sans écriture au portefeuille', async () => {
    const world = litigationWorld();
    world.directory.users.set(FINANCE_ID, 'Afi Finance');
    const record = await closedCaseWithRemainder(world);

    // Dossier en cours : un acte à venir doit rester couvert.
    expect(await rejection(asFinance(world, () => refund(world, record.id)))).toMatchObject({
      code: 'RECOVERY_INVALID_TRANSITION',
    });
    await stop(world, record.id);
    const balances = new Map(world.wallet.balances);
    const collections = world.moneyWallet.collections.size;
    const events = world.deps.cases.events.length;

    // Au-delà du reste (60 000 − 35 000) : refusé, rien n'est écrit.
    expect(
      await rejection(asFinance(world, () => refund(world, record.id, { amount: 25_001 }))),
    ).toMatchObject({
      code: 'RECOVERY_PAYMENT_AMOUNT_INVALID',
      details: { due: { amount: 25_000, currency: 'XOF' } },
    });
    for (const change of [
      { amount: 0 },
      { reference: '  ' },
      { refundedOn: '2026-12-08' },
      { refundedOn: '07/12/2026' },
      { idempotencyKey: 'court' },
    ]) {
      expect(await rejection(asFinance(world, () => refund(world, record.id, change)))).toMatchObject({
        code: 'RECOVERY_VALIDATION_FAILED',
      });
    }

    const partial = await asFinance(world, () => refund(world, record.id));
    expect(partial.refund).toMatchObject({
      caseId: record.id,
      amount: 10_000,
      reference: 'VIR-2026-0311',
      refundedOn: '2026-12-07',
      note: 'Virement au compte du créancier',
      recordedBy: FINANCE_ID,
    });
    expect(partial.recordedByName).toBe('Afi Finance');
    expect(partial.remainder).toBe(15_000);
    expect(partial.provisions).toEqual([
      expect.objectContaining({
        used: 35_000,
        provision: expect.objectContaining({ amount: 60_000, refunded: 10_000, status: 'paid' }),
      }),
    ]);

    const last = await asFinance(world, () =>
      refund(world, record.id, { idempotencyKey: 'provision-refund-0002', amount: 15_000 }),
    );
    expect(last.remainder).toBe(0);
    expect(last.provisions[0]?.provision).toMatchObject({ refunded: 25_000, status: 'refunded' });
    expect(
      await rejection(
        asFinance(world, () =>
          refund(world, record.id, { idempotencyKey: 'provision-refund-0003', amount: 1 }),
        ),
      ),
    ).toMatchObject({ code: 'RECOVERY_PAYMENT_AMOUNT_INVALID', details: { due: { amount: 0 } } });

    const entries = world.deps.cases.evidence.filter((entry) => entry.action === 'provision.refunded');
    expect(entries.map((entry) => [entry.summary, entry.amount, entry.internal])).toEqual([
      [
        'Reste des provisions de 10 000 FCFA rendu au créancier par la finance le 7 décembre 2026 ; ' +
          'reste à rendre : 15 000 FCFA',
        10_000,
        false,
      ],
      [
        'Reste des provisions de 15 000 FCFA rendu au créancier par la finance le 7 décembre 2026',
        15_000,
        false,
      ],
    ]);
    expect(world.deps.cases.audit.filter((entry) => entry.action === 'provision.refunded')).toEqual([
      expect.objectContaining({
        actorId: FINANCE_ID,
        entityId: record.id,
        details: {
          amount: 10_000,
          refundId: partial.refund.id,
          provisionIds: [partial.provisions[0]!.provision.id],
        },
      }),
      expect.objectContaining({ details: expect.objectContaining({ amount: 15_000 }) }),
    ]);
    // Rendu à la main par la finance : ni débit, ni crédit, ni événement.
    expect(world.wallet.balances).toEqual(balances);
    expect(world.moneyWallet.collections.size).toBe(collections);
    expect(world.deps.cases.events).toHaveLength(events);
  });

  it('idempotent par (auteur, clé) : même remboursement rendu, clé reprise sur un autre dossier refusée', async () => {
    const world = litigationWorld();
    const record = await closedCaseWithRemainder(world);
    await stop(world, record.id);
    const first = await asFinance(world, () => refund(world, record.id));
    const again = await asFinance(world, () => refund(world, record.id, { amount: 20_000 }));
    expect(again.refund).toEqual(first.refund);
    expect(again.remainder).toBe(15_000);
    expect(world.litigation.provisionRefundRows.size).toBe(1);
    expect(world.deps.cases.evidence.filter((entry) => entry.action === 'provision.refunded')).toHaveLength(
      1,
    );

    const other = { ...world.deps.cases.cases.get(record.id)!, id: '0192f1c4-0000-7000-8000-0000000ca5e2' };
    world.deps.cases.cases.set(other.id, structuredClone(other));
    expect(await rejection(asFinance(world, () => refund(world, other.id)))).toMatchObject({
      code: 'RECOVERY_IDEMPOTENCY_KEY_REUSED',
    });

    // Écriture concurrente : rien n'est écrit, le client recharge et réessaie.
    world.litigation.staleCommits = 1;
    expect(
      await rejection(
        asFinance(world, () => refund(world, record.id, { idempotencyKey: 'provision-refund-0002' })),
      ),
    ).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION' });
    expect(world.litigation.provisionRefundRows.size).toBe(1);
  });

  it('finance et super administrateur, double authentification récente ; refus aux autres rôles', async () => {
    const world = litigationWorld();
    const record = await closedCaseWithRemainder(world);
    await stop(world, record.id);
    const as = (userId: string, roles: string[], key: string) =>
      asStaffNow(world, userId, roles, () =>
        refund(world, record.id, { idempotencyKey: key, amount: 1_000 }),
      );
    for (const roles of [
      ['legal_officer'],
      ['recovery_admin'],
      ['recovery_supervisor'],
      ['recovery_agent'],
    ]) {
      expect(await rejection(as(LEGAL_OFFICER_ID, roles, 'provision-refund-0009'))).toMatchObject({
        code: 'AUTH_FORBIDDEN',
      });
    }
    expect(await rejection(asLegal(world, () => refund(world, record.id)))).toMatchObject({
      code: 'AUTH_FORBIDDEN',
    });
    expect((await as(SUPER_ADMIN_ID, ['super_admin'], 'provision-refund-0010')).remainder).toBe(24_000);
    const stale = await rejection(
      asFinance(world, () => {
        world.deps.clock.current = new Date(world.deps.clock.current.getTime() + 11 * 60_000);
        return refund(world, record.id, { idempotencyKey: 'provision-refund-0011' });
      }),
    );
    expect(stale).toMatchObject({ code: 'AUTH_MFA_REQUIRED' });
    expect(world.litigation.provisionRefundRows.size).toBe(1);
  });
});
