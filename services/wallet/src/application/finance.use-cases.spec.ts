import { runWithContext } from '@ksp/platform';
import {
  collectionEntries,
  type EntryLine,
  type Holder,
  type LedgerTransaction,
  type PaidObject,
  refundEntries,
  serviceCreditEntries,
  servicePaymentEntries,
  topUpEntries,
  type TransactionKind,
} from '../domain/ledger';
import { CSV_BOM, csvHeader } from '../domain/transactions-csv';
import { createFinanceUseCases, EXPORT_CHUNK_ROWS } from './finance.use-cases';
import { FINANCE_PERMISSIONS } from './rbac/permission-catalog';
import { FixedClock, InMemoryWallet, ORGANIZATION_ID, STAFF_ID, USER_ID } from './testing/fakes';
import { InMemoryFinanceLedger } from './testing/finance-fakes';

const USER: Holder = { type: 'user', id: USER_ID };
const ORG: Holder = { type: 'organization', id: ORGANIZATION_ID };
const OBJECT = '0192f1c4-0000-7000-8000-00000000e001';
const ALL = [
  FINANCE_PERMISSIONS.platformWallet,
  FINANCE_PERMISSIONS.transactions,
  FINANCE_PERMISSIONS.export,
  FINANCE_PERMISSIONS.activity.cleaning,
  FINANCE_PERMISSIONS.activity.recovery,
];

/** Membre du personnel avec ces permissions, double authentification faite (ou non). */
function as<T>(permissions: string[], fn: () => Promise<T>, options: { mfa?: boolean } = {}): Promise<T> {
  return runWithContext(
    {
      correlationId: 'c-test',
      user: {
        userId: STAFF_ID,
        sessionId: 's-test',
        activeContext: 'personal',
        roles: [],
        mfa: options.mfa ?? true,
        authTime: Math.floor(Date.now() / 1000),
        permissions,
      },
    },
    fn,
  );
}
const asFinance = <T>(fn: () => Promise<T>) => as(ALL, fn);
const asCleaningAdmin = <T>(fn: () => Promise<T>) => as([FINANCE_PERMISSIONS.activity.cleaning], fn);

function setup() {
  const store = new InMemoryWallet();
  const clock = new FixedClock(new Date('2026-11-27T10:00:00.000Z'));
  const useCases = createFinanceUseCases({ finance: new InMemoryFinanceLedger(store), clock });
  let n = 0;
  /** Écrit une transaction ; les dates avancent d'une minute à chaque écriture. */
  const write = async (
    kind: TransactionKind,
    caller: string,
    holder: Holder,
    amount: number,
    entries: EntryLine[],
    extra: Partial<LedgerTransaction> = {},
  ): Promise<LedgerTransaction> => {
    n += 1;
    const transaction: LedgerTransaction = {
      id: `0192f1c4-0000-7000-8000-${String(n).padStart(12, '0')}`,
      kind,
      caller,
      reference: `ref-${n}`,
      holder,
      amount,
      grossAmount: null,
      commission: null,
      commissionRateBps: null,
      description: `Écriture ${n}`,
      reversesTransactionId: null,
      payoutId: null,
      actorId: null,
      object: null,
      createdAt: new Date(Date.parse('2026-11-10T08:00:00.000Z') + n * 60_000),
      entries,
      ...extra,
    };
    expect((await store.record({ transaction })).kind).toBe('recorded');
    return transaction;
  };
  const object = (type: string, part: string | null = null): PaidObject => ({ type, id: OBJECT, part });
  const pay = (caller: string, holder: Holder, amount: number, paid: PaidObject) =>
    write(
      'service_payment',
      caller,
      holder,
      amount,
      servicePaymentEntries(
        holder,
        amount,
        paid.type === 'recovery_provision' ? 'ksp:recovery_provisions' : 'ksp:service_revenue',
      ),
      { object: paid },
    );
  /** Jeu d'écritures du Nettoyage et du Recouvrement. */
  const seed = async () => {
    await write('top_up', 'wallet', USER, 100_000, topUpEntries(USER, 100_000));
    await write('top_up', 'wallet', ORG, 500_000, topUpEntries(ORG, 500_000));
    const visitFee = await pay('cleaning', USER, 5_000, object('cleaning_request', 'visit_fee'));
    const session = await pay('cleaning', USER, 15_000, object('cleaning_session'));
    const invoice = await pay('billing', ORG, 120_000, object('billing_invoice'));
    const credit = await write('service_credit', 'cleaning', USER, 3_000, serviceCreditEntries(USER, 3_000), {
      object: object('cleaning_claim', 'credit'),
    });
    const collected = collectionEntries(ORG, 25_000, 1250);
    const collection = await write('collection', 'recovery', ORG, collected.net, collected.entries, {
      grossAmount: 25_000,
      commission: collected.commission,
      commissionRateBps: 1250,
    });
    const caseFee = await pay('recovery', ORG, 10_000, object('recovery_case_fee'));
    const provision = await pay('recovery', ORG, 40_000, object('recovery_provision'));
    const manual = await write('refund', 'wallet', USER, 2_000, refundEntries(USER, 2_000), {
      actorId: STAFF_ID,
    });
    return { visitFee, session, invoice, credit, collection, caseFee, provision, manual };
  };
  return { store, clock, useCases, write, seed, pay, object };
}

describe('portefeuille de la plateforme (ADR-065)', () => {
  it('gains par activité et par poste, recoupés avec les soldes ; la provision n’est jamais un gain', async () => {
    const { useCases, seed, store } = setup();
    await seed();
    const wallet = await asFinance(() => useCases.getPlatformWallet.execute({}));
    // Mois en cours à l'heure de Porto-Novo, jusqu'à maintenant.
    expect(wallet.from.toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect(wallet.to.toISOString()).toBe('2026-11-27T10:00:00.000Z');
    expect(wallet.activities).toEqual([
      {
        activity: 'cleaning',
        amount: 137_000,
        totalAmount: 137_000,
        categories: [
          { category: 'visit_fee', amount: 5_000, totalAmount: 5_000, linesCount: 1 },
          { category: 'session', amount: 15_000, totalAmount: 15_000, linesCount: 1 },
          { category: 'organization_invoice', amount: 120_000, totalAmount: 120_000, linesCount: 1 },
          { category: 'credit', amount: -3_000, totalAmount: -3_000, linesCount: 1 },
        ],
      },
      {
        activity: 'recovery',
        amount: 13_125,
        totalAmount: 13_125,
        categories: [
          { category: 'commission_deducted', amount: 3_125, totalAmount: 3_125, linesCount: 1 },
          { category: 'case_fee', amount: 10_000, totalAmount: 10_000, linesCount: 1 },
        ],
      },
      {
        activity: 'wallet',
        amount: -2_000,
        totalAmount: -2_000,
        categories: [{ category: 'manual_credit', amount: -2_000, totalAmount: -2_000, linesCount: 1 }],
      },
    ]);
    expect(wallet.revenue).toBe(148_125);
    expect(wallet.totalRevenue).toBe(148_125);
    expect(wallet.revenueAccounts).toEqual([
      { account: 'ksp:service_revenue', balance: 145_000 },
      { account: 'ksp:commission', balance: 3_125 },
    ]);
    // La somme des postes égale la variation des comptes de produit.
    expect(wallet.totalRevenue).toBe(
      (store.balances.get('ksp:service_revenue') ?? 0) + (store.balances.get('ksp:commission') ?? 0),
    );
    expect(wallet.thirdPartyFunds).toEqual({
      customerWallets: 415_000,
      customerWalletsCount: 2,
      owedToCreditors: 21_875,
      creditorsCount: 1,
      recoveryProvisions: 40_000,
      payoutsInTransit: 0,
      withdrawalsInTransit: 0,
      total: 476_875,
    });
    expect(wallet.fundsHeld).toBe(625_000);
    expect(wallet.fundsHeld).toBe(wallet.totalRevenue + wallet.thirdPartyFunds.total);
    expect(wallet.balanced).toBe(true);
    expect(JSON.stringify(wallet.activities)).not.toContain('provision');
  });

  it('période demandée : seules ses lignes comptent dans le gain, l’origine reste entière', async () => {
    const { useCases, seed } = setup();
    const { session } = await seed();
    const wallet = await asFinance(() =>
      useCases.getPlatformWallet.execute({
        from: session.createdAt.toISOString(),
        to: new Date(session.createdAt.getTime() + 1).toISOString(),
      }),
    );
    expect(wallet.revenue).toBe(15_000);
    expect(wallet.totalRevenue).toBe(148_125);
    expect(wallet.activities[0]?.categories).toContainEqual({
      category: 'visit_fee',
      amount: 0,
      totalAmount: 5_000,
      linesCount: 0,
    });
  });

  it('droits : permission du portefeuille, valable partout, et double authentification', async () => {
    const { useCases } = setup();
    await expect(asCleaningAdmin(() => useCases.getPlatformWallet.execute({}))).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
      details: { permission: 'wallet.platform_wallet.read' },
    });
    await expect(as(ALL, () => useCases.getPlatformWallet.execute({}), { mfa: false })).rejects.toMatchObject(
      { code: 'AUTH_MFA_REQUIRED' },
    );
    await expect(
      asCleaningAdmin(() =>
        useCases.listPlatformWalletStatement.execute({ page: { limit: 20, cursor: null } }),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    // Permission accordée dans une commune seulement : refusée, l'argent ne se lit pas par commune.
    await expect(
      runWithContext(
        {
          correlationId: 'c-test',
          user: {
            userId: STAFF_ID,
            sessionId: 's-test',
            activeContext: 'personal',
            roles: [],
            mfa: true,
            authTime: Math.floor(Date.now() / 1000),
            zonePermissions: { cotonou: ALL },
          },
        },
        () => useCases.getPlatformWallet.execute({}),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
  });

  it('période mal formée ou inversée : refusée', async () => {
    const { useCases } = setup();
    await expect(
      asFinance(() => useCases.getPlatformWallet.execute({ from: '2026-11-01' })),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED', details: { field: 'from' } });
    await expect(
      asFinance(() =>
        useCases.getPlatformWallet.execute({ from: '2026-11-02T00:00:00Z', to: '2026-11-01T00:00:00Z' }),
      ),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED', details: { field: 'to' } });
  });

  it('relevé : lignes des comptes de produit, les plus récentes d’abord, filtrées par poste', async () => {
    const { useCases, seed } = setup();
    const { collection, manual } = await seed();
    const all = await asFinance(() =>
      useCases.listPlatformWalletStatement.execute({ page: { limit: 3, cursor: null } }),
    );
    expect(all.items.map((line) => [line.category, line.amount])).toEqual([
      ['manual_credit', -2_000],
      ['case_fee', 10_000],
      ['commission_deducted', 3_125],
    ]);
    expect(all.items[0]?.transactionId).toBe(manual.id);
    expect(all.nextCursor).toBe(all.items[2]?.entryId);
    const commissions = await asFinance(() =>
      useCases.listPlatformWalletStatement.execute({
        page: { limit: 20, cursor: null },
        activity: 'recovery',
        category: 'commission_deducted',
      }),
    );
    expect(commissions.items).toHaveLength(1);
    expect(commissions.items[0]).toMatchObject({
      transactionId: collection.id,
      account: 'ksp:commission',
      kind: 'collection',
      balanceAfter: 3_125,
    });
    await expect(
      asFinance(() =>
        useCases.listPlatformWalletStatement.execute({ page: { limit: 20, cursor: null }, category: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED', details: { field: 'category' } });
  });
});

describe('historique des transactions (ADR-065)', () => {
  const page = { limit: 100, cursor: null };

  it('la finance voit tout, les plus récentes d’abord, avec activité, poste et produit', async () => {
    const { useCases, seed } = setup();
    const { manual, collection } = await seed();
    const list = await asFinance(() => useCases.listTransactions.execute({ page, filter: {} }));
    expect(list.items).toHaveLength(10);
    expect(list.items[0]).toMatchObject({ id: manual.id, activity: 'wallet', category: 'manual_credit' });
    expect(list.items.map((t) => `${t.activity}/${t.category}:${t.platformRevenue}`)).toEqual([
      'wallet/manual_credit:-2000',
      'recovery/provision:0',
      'recovery/case_fee:10000',
      'recovery/collection:3125',
      'cleaning/credit:-3000',
      'cleaning/organization_invoice:120000',
      'cleaning/session:15000',
      'cleaning/visit_fee:5000',
      'wallet/top_up:0',
      'wallet/top_up:0',
    ]);
    // Commission retenue : les encaissements qui en portent une.
    const commissions = await asFinance(() =>
      useCases.listTransactions.execute({ page, filter: { category: 'commission_deducted' } }),
    );
    expect(commissions.items.map((t) => t.id)).toEqual([collection.id]);
  });

  it('filtres cumulés : activité, poste, sorte, période, titulaire, objet, appelant', async () => {
    const { useCases, seed } = setup();
    const { session, invoice, caseFee } = await seed();
    const ids = async (filter: Parameters<typeof useCases.listTransactions.execute>[0]['filter']) =>
      (await asFinance(() => useCases.listTransactions.execute({ page, filter }))).items.map((t) => t.id);
    expect(await ids({ activity: 'cleaning', category: 'session' })).toEqual([session.id]);
    expect(await ids({ kind: 'service_payment', caller: 'billing' })).toEqual([invoice.id]);
    expect(await ids({ holder: ORG, kind: 'service_payment', caller: 'recovery' })).toHaveLength(2);
    expect(await ids({ objectType: 'recovery_case_fee', objectId: OBJECT })).toEqual([caseFee.id]);
    expect(
      await ids({
        from: session.createdAt.toISOString(),
        to: invoice.createdAt.toISOString(),
      }),
    ).toEqual([session.id]);
    // Poste d'une autre activité que celle demandée : aucune ligne.
    expect(await ids({ activity: 'cleaning', category: 'case_fee' })).toEqual([]);
    for (const filter of [
      { activity: 'tourism' },
      { kind: 'gift' },
      { caller: 'identity' },
      { objectType: 'recovery_case_fee' },
      { holder: { type: 'user', id: 'x' } },
      { from: 'hier' },
    ]) {
      await expect(
        asFinance(() => useCases.listTransactions.execute({ page, filter })),
      ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED' });
    }
  });

  it('un admin du Nettoyage ne reçoit que le Nettoyage : le filtre est forcé par le service', async () => {
    const { useCases, seed } = setup();
    const { collection, session } = await seed();
    const list = await asCleaningAdmin(() => useCases.listTransactions.execute({ page, filter: {} }));
    expect(list.items).toHaveLength(4);
    expect(new Set(list.items.map((t) => t.activity))).toEqual(new Set(['cleaning']));
    // Filtres qui viseraient une autre activité : jamais de ligne du Recouvrement.
    for (const filter of [{ caller: 'recovery' }, { category: 'collection' }, { kind: 'collection' }]) {
      const other = await asCleaningAdmin(() => useCases.listTransactions.execute({ page, filter }));
      expect(other.items).toEqual([]);
    }
    await expect(
      asCleaningAdmin(() => useCases.listTransactions.execute({ page, filter: { activity: 'recovery' } })),
    ).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
      details: { permission: 'wallet.transactions.read_recovery' },
    });
    await expect(
      asCleaningAdmin(() => useCases.listTransactions.execute({ page, filter: { activity: 'wallet' } })),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    // Détail : une transaction du Recouvrement est introuvable pour lui.
    await expect(
      asCleaningAdmin(() => useCases.getTransaction.execute({ transactionId: collection.id })),
    ).rejects.toMatchObject({ code: 'WALLET_TRANSACTION_NOT_FOUND' });
    const own = await asCleaningAdmin(() => useCases.getTransaction.execute({ transactionId: session.id }));
    expect(own.id).toBe(session.id);
  });

  it('sans permission de lecture, ou sans double authentification : refusé', async () => {
    const { useCases } = setup();
    await expect(
      as([FINANCE_PERMISSIONS.platformWallet, FINANCE_PERMISSIONS.export], () =>
        useCases.listTransactions.execute({ page, filter: {} }),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN', details: { permission: 'wallet.transactions.read' } });
    await expect(
      as(ALL, () => useCases.listTransactions.execute({ page, filter: {} }), { mfa: false }),
    ).rejects.toMatchObject({ code: 'AUTH_MFA_REQUIRED' });
    await expect(useCases.listTransactions.execute({ page, filter: {} })).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
  });

  it('détail : écritures équilibrées, auteur, objet, annulation', async () => {
    const { useCases, seed, write } = setup();
    const { collection, manual, session } = await seed();
    const detail = await asFinance(() => useCases.getTransaction.execute({ transactionId: collection.id }));
    expect(detail.entries).toEqual([
      { account: 'ksp:collections', direction: 'debit', amount: 25_000 },
      { account: `holder:organization:${ORGANIZATION_ID}`, direction: 'credit', amount: 21_875 },
      { account: 'ksp:commission', direction: 'credit', amount: 3_125 },
    ]);
    expect(detail).toMatchObject({ grossAmount: 25_000, commission: 3_125, reversedByTransactionId: null });
    expect(
      (await asFinance(() => useCases.getTransaction.execute({ transactionId: manual.id }))).actorId,
    ).toBe(STAFF_ID);
    const refund = await write('refund', 'cleaning', USER, 15_000, refundEntries(USER, 15_000), {
      reversesTransactionId: session.id,
      object: session.object,
    });
    const refunded = await asFinance(() => useCases.getTransaction.execute({ transactionId: session.id }));
    expect(refunded.reversedByTransactionId).toBe(refund.id);
    // Route d'une activité : une transaction d'une autre activité est introuvable, même pour la finance.
    await expect(
      asFinance(() =>
        useCases.getTransaction.execute({ transactionId: collection.id, activity: 'cleaning' }),
      ),
    ).rejects.toMatchObject({ code: 'WALLET_TRANSACTION_NOT_FOUND' });
    await expect(
      asFinance(() => useCases.getTransaction.execute({ transactionId: 'x' })),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED' });
    await expect(
      asFinance(() =>
        useCases.getTransaction.execute({ transactionId: '0192f1c4-0000-7000-8000-00000000ffff' }),
      ),
    ).rejects.toMatchObject({ code: 'WALLET_TRANSACTION_NOT_FOUND' });
  });
});

describe('export CSV des transactions (ADR-065)', () => {
  const period = { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' };

  it('mêmes lignes que la liste, dans le même ordre, après l’en-tête', async () => {
    const { useCases, seed } = setup();
    await seed();
    const list = await asFinance(() =>
      useCases.listTransactions.execute({ page: { limit: 100, cursor: null }, filter: period }),
    );
    const chunk = await asFinance(() => useCases.exportTransactions.execute({ filter: period }));
    expect(chunk.content.startsWith(CSV_BOM + csvHeader())).toBe(true);
    const lines = chunk.content
      .slice((CSV_BOM + csvHeader()).length)
      .split('\r\n')
      .filter(Boolean);
    expect(lines.map((line) => line.split(';')[1])).toEqual(list.items.map((t) => t.id));
    expect(chunk).toMatchObject({ rows: 10, nextCursor: null });
  });

  it('par morceaux : la suite reprend au curseur, sans en-tête ni doublon', async () => {
    const { useCases, write } = setup();
    for (let i = 0; i < EXPORT_CHUNK_ROWS + 5; i += 1) {
      await write('top_up', 'wallet', USER, 1_000, topUpEntries(USER, 1_000));
    }
    const first = await asFinance(() => useCases.exportTransactions.execute({ filter: period }));
    expect(first.rows).toBe(EXPORT_CHUNK_ROWS);
    expect(first.nextCursor).not.toBeNull();
    const second = await asFinance(() =>
      useCases.exportTransactions.execute({ filter: period, cursor: first.nextCursor! }),
    );
    expect(second).toMatchObject({ rows: 5, nextCursor: null });
    expect(second.content.startsWith('2026-11-10T')).toBe(true);
    const ids = (first.content + second.content)
      .split('\r\n')
      .slice(1)
      .filter(Boolean)
      .map((line) => line.split(';')[1]);
    expect(new Set(ids).size).toBe(EXPORT_CHUNK_ROWS + 5);
  });

  it('droits : permission d’export, dans la limite des activités lisibles', async () => {
    const { useCases, seed } = setup();
    await seed();
    await expect(
      as([FINANCE_PERMISSIONS.transactions], () => useCases.exportTransactions.execute({ filter: period })),
    ).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
      details: { permission: 'wallet.transactions.export' },
    });
    await expect(
      as([FINANCE_PERMISSIONS.export], () => useCases.exportTransactions.execute({ filter: period })),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN', details: { permission: 'wallet.transactions.read' } });
    const chunk = await as([FINANCE_PERMISSIONS.export, FINANCE_PERMISSIONS.activity.cleaning], () =>
      useCases.exportTransactions.execute({ filter: period }),
    );
    expect(chunk.rows).toBe(4);
    expect(chunk.content).not.toContain(';recovery;');
  });

  it('période obligatoire, 93 jours au plus', async () => {
    const { useCases } = setup();
    await expect(
      asFinance(() => useCases.exportTransactions.execute({ filter: { to: period.to } })),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED', details: { field: 'from' } });
    await expect(
      asFinance(() => useCases.exportTransactions.execute({ filter: { from: period.from } })),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED', details: { field: 'to' } });
    await expect(
      asFinance(() =>
        useCases.exportTransactions.execute({
          filter: { from: '2026-08-01T00:00:00Z', to: '2026-11-02T00:00:01Z' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'WALLET_VALIDATION_FAILED', details: { field: 'to' } });
    // 93 jours exactement : accepté ; aucune ligne, l'en-tête seul.
    const empty = await asFinance(() =>
      useCases.exportTransactions.execute({
        filter: { from: '2026-08-01T00:00:00Z', to: '2026-11-02T00:00:00Z' },
      }),
    );
    expect(empty).toEqual({ content: CSV_BOM + csvHeader(), nextCursor: null, rows: 0 });
  });
});
