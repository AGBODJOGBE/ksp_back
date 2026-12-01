import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type walletV1 } from '@ksp/contracts';
import { ReadinessRegistry, runWithContext } from '@ksp/platform';
import { Client, Pool } from 'pg';
import { createFinanceUseCases, EXPORT_CHUNK_ROWS } from '../src/application/finance.use-cases';
import { FINANCE_PERMISSIONS } from '../src/application/rbac/permission-catalog';
import { createUseCases } from '../src/application/use-cases';
import { classify } from '../src/domain/classification';
import { CSV_BOM, csvHeader } from '../src/domain/transactions-csv';
import { PrismaCreditRequests } from '../src/infrastructure/persistence/prisma-credit-requests';
import { PrismaFinanceLedger } from '../src/infrastructure/persistence/prisma-finance-ledger';
import { PrismaLedgerStore } from '../src/infrastructure/persistence/prisma-ledger.store';
import { PrismaWithdrawals } from '../src/infrastructure/persistence/prisma-withdrawals';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { HmacPhoneFingerprints } from '../src/infrastructure/security/hmac-phone-fingerprints';
import { SystemClock, UuidV7Generator } from '../src/infrastructure/system/system';
import { WalletFinanceGrpcController } from '../src/interfaces/grpc/wallet-finance.controller';

/**
 * Lecture de la finance contre un vrai PostgreSQL (ADR-065) : la base classe chaque transaction comme
 * le domaine, celles d'avant la migration comprises ; un jeu d'écritures du Nettoyage et du
 * Recouvrement donne par l'API le bon total par activité et par poste, recoupé avec les soldes des
 * comptes internes ; un admin du Nettoyage ne voit aucune ligne du Recouvrement ; l'export rend les
 * lignes de la liste ; 10 000 transactions se lisent par pages. Le circuit de l'argent ne change
 * pas : aucun solde ne bouge, le grand livre reste immuable. Ignoré sans TEST_DATABASE_URL.
 */
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const migrations = () =>
  readdirSync(MIGRATIONS)
    .filter((name) => /^\d{4}_/.test(name))
    .sort();
const sqlOf = (migration: string) => readFileSync(join(MIGRATIONS, migration, 'migration.sql'), 'utf8');

const USER = { type: 'user', id: '0192f1c4-0000-7000-8000-00000000c001' };
const ORG = { type: 'organization', id: '0192f1c4-0000-7000-8000-00000000a001' };
const CREDITOR = { type: 'organization', id: '0192f1c4-0000-7000-8000-00000000a002' };
const STAFF = '0192f1c4-0000-7000-8000-00000000d001';
const xof = (amount: number) => ({ amount, currency: 'XOF' });
const uuid = (n: number) => `0192f1c4-0000-7000-8000-${String(n).padStart(12, '0')}`;

async function openSchema(name: string, until?: string) {
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${name}`);
  await admin.end();
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${name}` });
  for (const migration of migrations()) {
    if (until && migration >= until) break;
    await pool.query(sqlOf(migration));
  }
  return pool;
}

async function closeSchema(name: string, pool: Pool | undefined) {
  await pool?.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
  await pool?.end();
}

describeWithDatabase('finance : activité et poste calculés par la base (PostgreSQL)', () => {
  const schema = `wallet_finance_rule_${Date.now()}`;
  let pool: Pool;

  beforeAll(async () => {
    pool = await openSchema(schema);
  }, 60_000);

  afterAll(() => closeSchema(schema, pool));

  it('la base classe comme le domaine, sur toutes les combinaisons', async () => {
    const kinds = [
      'collection',
      'reversal',
      'payout_hold',
      'payout_settlement',
      'payout_release',
      'top_up',
      'service_payment',
      'refund',
      'service_credit',
      'withdrawal_hold',
      'withdrawal_settlement',
      'withdrawal_release',
      'adjustment',
    ];
    const callers = ['cleaning', 'billing', 'recovery', 'wallet', 'tourism'];
    const objectTypes = [
      'cleaning_request',
      'cleaning_session',
      'cleaning_claim',
      'cleaning_mission',
      'billing_invoice',
      'billing_commission_invoice',
      'billing_subscription',
      'recovery_case_fee',
      'recovery_study_fee',
      'recovery_provision',
      'recovery_other',
    ];
    const parts = ['visit_fee', 'credit', 'deposit'];
    const { rows } = await pool.query<{
      kind: string;
      caller: string;
      object_type: string | null;
      object_part: string | null;
      holder_type: string;
      classification: string;
    }>(
      `SELECT k AS kind, c AS caller, o AS object_type, p AS object_part, h AS holder_type,
              ledger_classification(k, c, o, p, h) AS classification
         FROM unnest($1::text[]) k
         CROSS JOIN unnest($2::text[]) c
         CROSS JOIN (SELECT unnest($3::text[]) AS o UNION ALL SELECT NULL) objects
         CROSS JOIN (SELECT unnest($4::text[]) AS p UNION ALL SELECT NULL) object_parts
         CROSS JOIN unnest(ARRAY['user', 'organization']) h`,
      [kinds, callers, objectTypes, parts],
    );
    expect(rows).toHaveLength(13 * 5 * 12 * 4 * 2);
    const differences = rows.filter((row) => {
      const expected = classify({
        kind: row.kind,
        caller: row.caller,
        objectType: row.object_type,
        objectPart: row.object_part,
        holderType: row.holder_type,
      });
      return row.classification !== `${expected.activity}/${expected.category}`;
    });
    expect(differences).toEqual([]);
    // Chaque activité et chaque poste d'une transaction sont atteints au moins une fois.
    expect([...new Set(rows.map((row) => row.classification))].sort()).toEqual([
      'cleaning/credit',
      'cleaning/customer_invoice',
      'cleaning/organization_invoice',
      'cleaning/session',
      'cleaning/visit_fee',
      'recovery/case_fee',
      'recovery/collection',
      'recovery/commission_invoiced',
      'recovery/credit',
      'recovery/payout',
      'recovery/provision',
      'recovery/study_fee',
      'wallet/manual_credit',
      'wallet/other',
      'wallet/top_up',
      'wallet/withdrawal',
    ]);
  });

  it('index de l’historique et du relevé présents', async () => {
    const { rows } = await pool.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE 'ledger_%created_at%' ORDER BY 1",
    );
    expect(rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        'ledger_entries_account_code_created_at_id_idx',
        'ledger_transactions_activity_category_created_at_id_idx',
        'ledger_transactions_created_at_id_idx',
        'ledger_transactions_kind_created_at_id_idx',
      ]),
    );
  });
});

describeWithDatabase('finance : transactions écrites avant la migration (PostgreSQL)', () => {
  const schema = `wallet_finance_before_${Date.now()}`;
  let pool: Pool;

  beforeAll(async () => {
    // Base d'avant : toutes les migrations sauf celle de l'activité et du poste.
    pool = await openSchema(schema, '0011_');
  }, 60_000);

  afterAll(() => closeSchema(schema, pool));

  it('classées par la migration, sans qu’aucun solde ni aucune écriture ne change', async () => {
    const write = async (
      n: number,
      row: { kind: string; caller: string; holder: typeof USER; amount: number; gross?: number },
      object: { type: string; part: string | null } | null,
      entries: [string, 'debit' | 'credit', number][],
    ) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const [code] of entries.filter(([account]) => !account.startsWith('ksp:'))) {
          await client.query(
            'INSERT INTO ledger_accounts (code, kind, holder_type, holder_id, normal_side) ' +
              "VALUES ($1, $2, $3, $4::uuid, 'credit') ON CONFLICT DO NOTHING",
            [code, code.split(':')[0], row.holder.type, row.holder.id],
          );
        }
        await client.query(
          'INSERT INTO ledger_transactions (id, kind, caller, reference, holder_type, holder_id, amount, ' +
            'gross_amount, commission, description, object_type, object_id, object_part, created_at) ' +
            "VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7, $8, $9, 'avant', $10, $11::uuid, $12, now())",
          [
            uuid(n),
            row.kind,
            row.caller,
            `avant-${n}`,
            row.holder.type,
            row.holder.id,
            row.amount,
            row.gross ?? null,
            row.gross ? row.gross - row.amount : null,
            object?.type ?? null,
            object ? uuid(900 + n) : null,
            object?.part ?? null,
          ],
        );
        for (const [index, [account, direction, amount]] of entries.entries()) {
          await client.query(
            'INSERT INTO ledger_entries (id, transaction_id, account_code, direction, amount, created_at) ' +
              'VALUES ($1::uuid, $2::uuid, $3, $4, $5, now())',
            [uuid(n * 10 + index + 5000), uuid(n), account, direction, amount],
          );
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };
    const prepaid = `prepaid:user:${USER.id}`;
    await write(1, { kind: 'top_up', caller: 'wallet', holder: USER, amount: 50_000 }, null, [
      ['ksp:prepaid_funds', 'debit', 50_000],
      [prepaid, 'credit', 50_000],
    ]);
    await write(
      2,
      { kind: 'service_payment', caller: 'cleaning', holder: USER, amount: 5_000 },
      { type: 'cleaning_request', part: 'visit_fee' },
      [
        [prepaid, 'debit', 5_000],
        ['ksp:service_revenue', 'credit', 5_000],
      ],
    );
    await write(
      3,
      { kind: 'collection', caller: 'recovery', holder: ORG, amount: 21_875, gross: 25_000 },
      null,
      [
        ['ksp:collections', 'debit', 25_000],
        [`holder:organization:${ORG.id}`, 'credit', 21_875],
        ['ksp:commission', 'credit', 3_125],
      ],
    );
    // Objet d'avant la refonte, que la règle ne connaît pas : classé, jamais refusé.
    await write(
      4,
      { kind: 'service_payment', caller: 'cleaning', holder: USER, amount: 8_000 },
      { type: 'cleaning_mission', part: 'deposit' },
      [
        [prepaid, 'debit', 8_000],
        ['ksp:service_revenue', 'credit', 8_000],
      ],
    );
    const snapshot = async () => ({
      accounts: (await pool.query('SELECT code, balance FROM ledger_accounts ORDER BY code')).rows,
      entries: (
        await pool.query(
          'SELECT id, transaction_id, account_code, direction, amount, balance_after FROM ledger_entries ORDER BY id',
        )
      ).rows,
      transactions: (
        await pool.query(
          'SELECT id, kind, caller, reference, amount, gross_amount, commission FROM ledger_transactions ORDER BY id',
        )
      ).rows,
    });
    const before = await snapshot();

    await pool.query(sqlOf(migrations().find((name) => name.startsWith('0011_'))!));

    expect(await snapshot()).toEqual(before);
    const { rows } = await pool.query('SELECT activity, category FROM ledger_transactions ORDER BY id');
    expect(rows).toEqual([
      { activity: 'wallet', category: 'top_up' },
      { activity: 'cleaning', category: 'visit_fee' },
      { activity: 'recovery', category: 'collection' },
      { activity: 'wallet', category: 'other' },
    ]);
    // Le grand livre reste immuable, et l'activité ne s'écrit pas : elle se calcule.
    await expect(pool.query("UPDATE ledger_transactions SET description = 'x'")).rejects.toThrow();
    await expect(pool.query("UPDATE ledger_transactions SET activity = 'cleaning'")).rejects.toThrow();
    await expect(pool.query('DELETE FROM ledger_entries')).rejects.toThrow();
    await expect(pool.query('TRUNCATE ledger_transactions CASCADE')).rejects.toThrow();
  });
});

describeWithDatabase('finance : portefeuille de la plateforme et historique (PostgreSQL)', () => {
  const schema = `wallet_finance_${Date.now()}`;
  let pool: Pool;
  let prisma: PrismaService;
  let useCases: ReturnType<typeof createUseCases>;
  let api: WalletFinanceGrpcController;
  /** Recharges confirmées par payment : paiement → titulaire et montant. */
  const topUps = new Map<string, { holder: typeof USER; amount: number }>();
  let key = 0;

  const withUser = (permissions: string[], roles: string[] = []) => ({
    userId: STAFF,
    sessionId: 's-int',
    activeContext: 'personal',
    roles: roles.map((role) => ({ role, scopeType: 'global' as const })),
    mfa: true,
    authTime: Math.floor(Date.now() / 1000),
    permissions,
  });
  const asService = <T>(service: string, fn: () => Promise<T>) =>
    runWithContext({ correlationId: 'c-int', callerService: service }, fn);
  const asFinance = <T>(fn: () => Promise<T>) =>
    runWithContext(
      {
        correlationId: 'c-int',
        callerService: 'gateway',
        user: withUser(
          [
            FINANCE_PERMISSIONS.platformWallet,
            FINANCE_PERMISSIONS.transactions,
            FINANCE_PERMISSIONS.export,
            FINANCE_PERMISSIONS.activity.cleaning,
            FINANCE_PERMISSIONS.activity.recovery,
          ],
          ['finance_officer'],
        ),
      },
      fn,
    );
  const asCleaningAdmin = <T>(fn: () => Promise<T>) =>
    runWithContext(
      {
        correlationId: 'c-int',
        callerService: 'gateway',
        user: withUser(
          [FINANCE_PERMISSIONS.activity.cleaning, FINANCE_PERMISSIONS.export],
          ['cleaning_admin'],
        ),
      },
      fn,
    );

  const topUp = async (holder: typeof USER, amount: number) => {
    key += 1;
    const paymentId = uuid(70_000 + key);
    topUps.set(paymentId, { holder, amount });
    const outcome = await useCases.creditTopUp.execute({
      eventId: uuid(71_000 + key),
      eventType: 'payment.intent.succeeded',
      paymentId,
      subjectId: holder.id,
      customerId: USER.id,
      organizationId: holder.type === 'organization' ? holder.id : null,
      amount,
    });
    expect(outcome).toBe('recorded');
  };
  const debit = async (
    service: string,
    holder: typeof USER,
    amount: number,
    objectType: string,
    part = '',
  ) => {
    key += 1;
    const objectId = uuid(80_000 + key);
    const result = await asService(service, () =>
      useCases.debitPrepaid.execute({
        idempotencyKey: `${objectType}:${objectId}${part ? `:${part}` : ''}`,
        holder,
        amount: xof(amount),
        object: { objectType, objectId, part },
        description: `Paiement ${objectType}`,
      }),
    );
    return { ...result.transaction, objectId };
  };
  const credit = async (
    service: string,
    holder: typeof USER,
    amount: number,
    objectType: string,
    part = '',
  ) => {
    key += 1;
    const objectId = uuid(80_000 + key);
    const result = await asService(service, () =>
      useCases.creditByService.execute({
        idempotencyKey: `credit:${objectType}:${objectId}`,
        holder,
        amount: xof(amount),
        object: { objectType, objectId, part },
        kind: 'commercial_gesture',
        description: `Crédit ${objectType}`,
        relatedTransactionId: '',
      }),
    );
    return result.transaction;
  };
  const balanceOf = async (code: string) => {
    const { rows } = await pool.query('SELECT balance FROM ledger_accounts WHERE code = $1', [code]);
    return Number(rows[0]?.balance ?? 0);
  };
  /** Somme des soldes des comptes d'une sorte (prepaid, holder), lue dans la base. */
  const sumOf = async (kind: string) => {
    const { rows } = await pool.query(
      'SELECT COALESCE(SUM(balance), 0) AS total FROM ledger_accounts WHERE kind = $1',
      [kind],
    );
    return Number(rows[0].total);
  };
  /** Filtre complet d'une liste : les champs absents sont vides, comme dans un message gRPC. */
  const filterOf = (filter: Partial<walletV1.TransactionFilter> = {}): walletV1.TransactionFilter => ({
    activity: '',
    category: '',
    kind: '',
    from: '',
    to: '',
    objectType: '',
    objectId: '',
    caller: '',
    ...filter,
  });
  /** Toutes les pages d'une liste de transactions. */
  const allTransactions = async (
    run: <T>(fn: () => Promise<T>) => Promise<T>,
    filter: Partial<walletV1.TransactionFilter> = {},
    limit = 100,
  ) => {
    const transactions = [];
    let cursor = '';
    do {
      const page = await run(() =>
        api.listTransactions({ page: { limit, cursor }, filter: filterOf(filter) }),
      );
      transactions.push(...page.transactions);
      cursor = page.nextCursor;
    } while (cursor);
    return transactions;
  };
  /** Tous les morceaux d'un export, mis bout à bout. */
  const exportAll = async (
    run: <T>(fn: () => Promise<T>) => Promise<T>,
    filter: Partial<walletV1.TransactionFilter>,
  ) => {
    let content = '';
    let cursor = '';
    let chunks = 0;
    do {
      const chunk = await run(() => api.exportTransactions({ filter: filterOf(filter), cursor }));
      content += chunk.content;
      cursor = chunk.nextCursor;
      chunks += 1;
    } while (cursor);
    return { content, chunks };
  };
  const csvRows = (content: string) =>
    content
      .slice((CSV_BOM + csvHeader()).length)
      .split('\r\n')
      .filter(Boolean)
      .map((line) => line.split(';'));
  const WIDE = { from: '2026-01-01T00:00:00Z', to: '2099-01-01T00:00:00Z' };
  /** Période d'export qui couvre maintenant : 93 jours au plus. */
  const recent = () => ({
    from: new Date(Date.now() - 80 * 86_400_000).toISOString(),
    to: new Date(Date.now() + 86_400_000).toISOString(),
  });

  beforeAll(async () => {
    pool = await openSchema(schema);
    const url = new URL(databaseUrl as string);
    url.searchParams.set('schema', schema);
    process.env.DATABASE_URL = url.toString();
    prisma = new PrismaService(new ReadinessRegistry());
    await prisma.$connect();
    const store = new PrismaLedgerStore(prisma);
    useCases = createUseCases({
      ledger: store,
      payouts: store,
      withdrawals: new PrismaWithdrawals(prisma),
      executor: { request: async () => ({ payoutId: 'pay-1' }) },
      topUps: {
        create: async () => {
          throw new Error('non utilisé');
        },
        get: async (paymentId) => {
          const known = topUps.get(paymentId);
          if (!known) return null;
          return {
            paymentId,
            status: 'succeeded',
            holderId: known.holder.id,
            customerId: USER.id,
            organizationId: known.holder.type === 'organization' ? known.holder.id : null,
            amount: known.amount,
            receivedAmount: known.amount,
          };
        },
      },
      fingerprints: new HmacPhoneFingerprints('test-phone-hash-secret-0123456789abcdef'),
      settings: {
        ledgerCallers: ['recovery'],
        debitCallers: ['cleaning', 'billing', 'recovery'],
        creditCallers: ['cleaning', 'billing'],
        topUpMin: 500,
        topUpMax: 1_000_000,
        manualRefundMax: 100_000,
        creditApprovalThreshold: 50_000,
        debitCheckDelayMinutes: 30,
      },
      debitChecks: { debitStatus: async () => 'recorded' },
      creditRequests: new PrismaCreditRequests(prisma),
      clock: new SystemClock(),
      ids: new UuidV7Generator(),
    });
    api = new WalletFinanceGrpcController(
      createFinanceUseCases({ finance: new PrismaFinanceLedger(prisma), clock: new SystemClock() }),
    );
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await closeSchema(schema, pool);
  });

  it('critère de fin : totaux par activité et par poste, recoupés avec les soldes ; droits ; export', async () => {
    // --- Nettoyage : frais de visite, séances, facture mensuelle payée, avoirs ----------------------
    await topUp(USER, 100_000);
    await topUp(ORG, 500_000);
    await debit('cleaning', USER, 5_000, 'cleaning_request', 'visit_fee');
    const refundedFee = await debit('cleaning', USER, 5_000, 'cleaning_request', 'visit_fee');
    await debit('cleaning', USER, 15_000, 'cleaning_session');
    await debit('cleaning', USER, 15_000, 'cleaning_session');
    await debit('billing', ORG, 120_000, 'billing_invoice');
    await credit('billing', ORG, 20_000, 'billing_invoice');
    await credit('cleaning', USER, 3_000, 'cleaning_claim', 'credit');
    await asService('cleaning', () =>
      useCases.refundDebit.execute({ transactionId: refundedFee.id, reason: 'visite annulée par KSP' }),
    );
    // --- Recouvrement : encaissement avec commission retenue, commission facturée, frais de dossier,
    // provision, reversement au créancier --------------------------------------------------------
    const collection = await asService('recovery', () =>
      useCases.recordCollection.execute({
        holder: CREDITOR,
        grossAmount: xof(200_000),
        commissionRateBps: 1250,
        reference: 'payment:critere-1',
        description: 'Échéance 1/4',
      }),
    );
    await debit('billing', ORG, 30_000, 'billing_commission_invoice');
    await debit('recovery', ORG, 10_000, 'recovery_case_fee');
    const provision = await debit('recovery', ORG, 40_000, 'recovery_provision');
    await asService('recovery', () =>
      useCases.requestPayout.execute({
        idempotencyKey: 'critere-reversement-1',
        holder: CREDITOR,
        amount: xof(50_000),
        beneficiary: { phone: '+2290197000045', operator: 'mtn', name: 'SARL Bénin Immo' },
      }),
    );
    // --- Hors métier : crédit saisi par la finance -------------------------------------------------
    await runWithContext(
      { correlationId: 'c-int', callerService: 'gateway', user: withUser([], ['finance_officer']) },
      () =>
        useCases.creditPrepaidWallet.execute({
          idempotencyKey: 'critere-geste-0001',
          holder: USER,
          kind: 'refund',
          amount: xof(2_000),
          reason: 'Geste commercial après un retard de séance',
          paymentId: '',
        }),
    );

    // 1. Le bon total par activité et par poste.
    const wallet = await asFinance(() => api.getPlatformWallet({ from: '', to: '' }));
    const postes = Object.fromEntries(
      wallet.activities.map((activity) => [
        activity.activity,
        {
          total: activity.totalAmount?.amount,
          postes: Object.fromEntries(
            activity.categories.map((category) => [category.category, category.totalAmount?.amount]),
          ),
        },
      ]),
    );
    expect(postes).toEqual({
      cleaning: {
        total: 132_000,
        postes: { visit_fee: 10_000, session: 30_000, organization_invoice: 120_000, credit: -28_000 },
      },
      recovery: {
        total: 65_000,
        postes: { commission_deducted: 25_000, commission_invoiced: 30_000, case_fee: 10_000 },
      },
      wallet: { total: -2_000, postes: { manual_credit: -2_000 } },
    });
    // Tout est du mois en cours : le gain de la période égale le gain depuis l'origine.
    expect(wallet.revenue).toEqual(xof(195_000));
    expect(wallet.totalRevenue).toEqual(xof(195_000));

    // 2. La somme des postes de produit = variation des comptes ksp:service_revenue et ksp:commission
    // (nuls au départ), lus directement dans la base.
    const serviceRevenue = await balanceOf('ksp:service_revenue');
    const commission = await balanceOf('ksp:commission');
    expect({ serviceRevenue, commission }).toEqual({ serviceRevenue: 170_000, commission: 25_000 });
    expect(wallet.totalRevenue?.amount).toBe(serviceRevenue + commission);
    expect(wallet.revenueAccounts).toEqual([
      { account: 'ksp:service_revenue', balance: xof(170_000) },
      { account: 'ksp:commission', balance: xof(25_000) },
    ]);

    // 3. La provision n'est jamais comptée comme un gain : elle est de l'argent de tiers.
    expect(wallet.activities.flatMap((activity) => activity.categories.map((c) => c.category))).not.toContain(
      'provision',
    );
    expect(wallet.thirdPartyFunds).toEqual({
      customerWallets: xof(await sumOf('prepaid')),
      customerWalletsCount: 2,
      owedToCreditors: xof(125_000),
      creditorsCount: 1,
      recoveryProvisions: xof(40_000),
      payoutsInTransit: xof(50_000),
      withdrawalsInTransit: xof(0),
      total: xof((await sumOf('prepaid')) + 125_000 + 40_000 + 50_000),
    });
    expect(await balanceOf('ksp:recovery_provisions')).toBe(40_000);
    expect(wallet.fundsHeld?.amount).toBe(
      (await balanceOf('ksp:collections')) + (await balanceOf('ksp:prepaid_funds')),
    );
    expect(wallet.fundsHeld?.amount).toBe(195_000 + (wallet.thirdPartyFunds?.total?.amount ?? 0));
    expect(wallet.balanced).toBe(true);
    const provisionLine = (
      await asFinance(() => api.getTransaction({ transactionId: provision.id, activity: '' }))
    ).transaction!;
    expect(provisionLine).toMatchObject({
      activity: 'recovery',
      category: 'provision',
      platformRevenue: xof(0),
    });

    // Relevé du portefeuille : ses lignes redonnent le gain, la commission retenue y a son poste.
    const statement = await asFinance(() =>
      api.listPlatformWalletStatement({
        page: { limit: 100, cursor: '' },
        activity: '',
        category: '',
        from: '',
        to: '',
      }),
    );
    expect(statement.lines.reduce((sum, line) => sum + (line.amount?.amount ?? 0), 0)).toBe(195_000);
    expect(statement.lines.find((line) => line.category === 'commission_deducted')).toMatchObject({
      transactionId: collection.transaction.id,
      account: 'ksp:commission',
      amount: xof(25_000),
      balanceAfter: xof(25_000),
    });

    // 4. Un admin du Nettoyage ne voit aucune ligne du Recouvrement.
    const everything = await allTransactions(asFinance);
    const cleaningOnly = await allTransactions(asCleaningAdmin);
    expect(everything).toHaveLength(16);
    expect(cleaningOnly).toHaveLength(8);
    expect(new Set(cleaningOnly.map((transaction) => transaction.activity))).toEqual(new Set(['cleaning']));
    expect(cleaningOnly.map((transaction) => transaction.id)).toEqual(
      everything.filter((transaction) => transaction.activity === 'cleaning').map((t) => t.id),
    );
    await expect(
      asCleaningAdmin(() =>
        api.listTransactions({ page: { limit: 20, cursor: '' }, filter: filterOf({ activity: 'recovery' }) }),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    await expect(
      asCleaningAdmin(() => api.getTransaction({ transactionId: collection.transaction.id, activity: '' })),
    ).rejects.toMatchObject({ code: 'WALLET_TRANSACTION_NOT_FOUND' });
    await expect(asCleaningAdmin(() => api.getPlatformWallet({ from: '', to: '' }))).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
    });

    // Détail : écritures équilibrées de l'encaissement, commission retenue.
    const detail = (
      await asFinance(() => api.getTransaction({ transactionId: collection.transaction.id, activity: '' }))
    ).transaction!;
    expect(detail.entries).toEqual([
      { account: 'ksp:collections', direction: 'debit', amount: xof(200_000) },
      { account: `holder:organization:${CREDITOR.id}`, direction: 'credit', amount: xof(175_000) },
      { account: 'ksp:commission', direction: 'credit', amount: xof(25_000) },
    ]);
    expect(detail).toMatchObject({
      category: 'collection',
      platformRevenue: xof(25_000),
      caller: 'recovery',
    });
    const refunded = (
      await asFinance(() => api.getTransaction({ transactionId: refundedFee.id, activity: '' }))
    ).transaction!;
    expect(refunded.reversedByTransactionId).not.toBe('');

    // 5. L'export rend les mêmes lignes que la liste, dans le même ordre.
    const exported = await exportAll(asFinance, recent());
    expect(csvRows(exported.content).map((row) => row[1])).toEqual(everything.map((t) => t.id));
    expect(csvRows(exported.content).map((row) => `${row[3]}/${row[4]}:${row[8]}`)).toEqual(
      everything.map((t) => `${t.activity}/${t.category}:${t.platformRevenue?.amount}`),
    );
    const cleaningExport = await exportAll(asCleaningAdmin, recent());
    expect(csvRows(cleaningExport.content).map((row) => row[1])).toEqual(cleaningOnly.map((t) => t.id));

    // Filtres : par poste, par titulaire, par objet, par appelant.
    expect(await allTransactions(asFinance, { category: 'commission_deducted' })).toHaveLength(1);
    expect(await allTransactions(asFinance, { category: 'credit' })).toHaveLength(3);
    expect(await allTransactions(asFinance, { holder: CREDITOR })).toHaveLength(2);
    expect(await allTransactions(asFinance, { caller: 'billing', kind: 'service_payment' })).toHaveLength(2);
    expect(
      await allTransactions(asFinance, { objectType: 'recovery_provision', objectId: provision.objectId }),
    ).toHaveLength(1);
    expect(await allTransactions(asFinance, { ...WIDE, activity: 'wallet' })).toHaveLength(3);
  }, 60_000);

  it('10 000 transactions : pages, filtres et export restent exacts', async () => {
    const LOAD = 10_000;
    const loadUser = '0192f1c4-0000-7000-8000-00000000c0ad';
    const prepaid = `prepaid:user:${loadUser}`;
    const before = (await pool.query('SELECT count(*)::int AS n FROM ledger_transactions')).rows[0]
      .n as number;
    const revenueBefore = await balanceOf('ksp:service_revenue');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO ledger_accounts (code, kind, holder_type, holder_id, normal_side) ' +
          "VALUES ($1, 'prepaid', 'user', $2::uuid, 'credit')",
        [prepaid, loadUser],
      );
      // Une recharge qui couvre tous les paiements, puis 10 000 paiements du mois passé, une par minute.
      await client.query(
        'INSERT INTO ledger_transactions (id, kind, caller, reference, holder_type, holder_id, amount, description, created_at) ' +
          "VALUES ('0193b000-0000-7000-8000-ffffffffffff', 'top_up', 'wallet', 'charge-recharge', 'user', $1::uuid, " +
          "200000000, 'Recharge', now() - interval '40 days')",
        [loadUser],
      );
      await client.query(
        'INSERT INTO ledger_entries (id, transaction_id, account_code, direction, amount, created_at) VALUES ' +
          "('0193b000-0000-7000-9000-fffffffffff0', '0193b000-0000-7000-8000-ffffffffffff', 'ksp:prepaid_funds', 'debit', 200000000, now() - interval '40 days'), " +
          "('0193b000-0000-7000-9000-fffffffffff1', '0193b000-0000-7000-8000-ffffffffffff', $1, 'credit', 200000000, now() - interval '40 days')",
        [prepaid],
      );
      await client.query(
        `INSERT INTO ledger_transactions (id, kind, caller, reference, holder_type, holder_id, amount, description,
                                          object_type, object_id, object_part, created_at)
         SELECT ('0193b000-0000-7000-8000-' || lpad(to_hex(i), 12, '0'))::uuid, 'service_payment',
                CASE i % 4 WHEN 2 THEN 'recovery' WHEN 3 THEN 'billing' ELSE 'cleaning' END,
                'charge-' || i, 'user', $1::uuid, 1000 + i % 4, 'Paiement de charge',
                CASE i % 4 WHEN 0 THEN 'cleaning_session' WHEN 1 THEN 'cleaning_request'
                           WHEN 2 THEN 'recovery_case_fee' ELSE 'billing_invoice' END,
                ('0193b000-0000-7000-a000-' || lpad(to_hex(i), 12, '0'))::uuid,
                CASE i % 4 WHEN 1 THEN 'visit_fee' END,
                now() - interval '30 days' + i * interval '1 minute'
           FROM generate_series(1, $2::int) AS i`,
        [loadUser, LOAD],
      );
      await client.query(
        `INSERT INTO ledger_entries (id, transaction_id, account_code, direction, amount, created_at)
         SELECT ('0193b000-0000-7000-9000-' || lpad(to_hex(i * 2 + side), 12, '0'))::uuid,
                ('0193b000-0000-7000-8000-' || lpad(to_hex(i), 12, '0'))::uuid,
                CASE side WHEN 0 THEN $1 ELSE 'ksp:service_revenue' END,
                CASE side WHEN 0 THEN 'debit' ELSE 'credit' END, 1000 + i % 4,
                now() - interval '30 days' + i * interval '1 minute'
           FROM generate_series(1, $2::int) AS i CROSS JOIN generate_series(0, 1) AS side`,
        [prepaid, LOAD],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await pool.query('ANALYZE ledger_transactions');
    await pool.query('ANALYZE ledger_entries');

    // Toutes les pages : chaque transaction une fois, les plus récentes d'abord.
    const started = Date.now();
    const firstPage = await asFinance(() =>
      api.listTransactions({ page: { limit: 100, cursor: '' }, filter: filterOf() }),
    );
    const firstPageMs = Date.now() - started;
    expect(firstPage.transactions).toHaveLength(100);
    expect(firstPageMs).toBeLessThan(2_000);
    const all = await allTransactions(asFinance, {}, 100);
    expect(all).toHaveLength(before + LOAD + 1);
    expect(new Set(all.map((transaction) => transaction.id)).size).toBe(all.length);
    const dates = all.map((transaction) => transaction.createdAt);
    expect([...dates].sort().reverse()).toEqual(dates);

    // Filtres : les comptes de l'API sont ceux de la base.
    const count = async (where: string) =>
      (await pool.query(`SELECT count(*)::int AS n FROM ledger_transactions WHERE ${where}`)).rows[0]
        .n as number;
    const sessions = await allTransactions(asFinance, { activity: 'cleaning', category: 'session' });
    expect(sessions).toHaveLength(await count("caller = 'cleaning' AND object_type = 'cleaning_session'"));
    expect(sessions.length).toBeGreaterThanOrEqual(LOAD / 4);
    const cleaning = await allTransactions(asCleaningAdmin);
    expect(cleaning).toHaveLength(await count("activity = 'cleaning'"));
    expect(cleaning.some((transaction) => transaction.activity !== 'cleaning')).toBe(false);
    const window = {
      from: new Date(Date.now() - 30 * 86_400_000 + 3_600_000).toISOString(),
      to: new Date(Date.now() - 30 * 86_400_000 + 2 * 3_600_000).toISOString(),
    };
    const inWindow = await allTransactions(asFinance, { ...window, kind: 'service_payment' });
    expect(inWindow).toHaveLength(60);

    // Export par morceaux : les lignes de la liste, dans le même ordre.
    const period = recent();
    const exported = await exportAll(asFinance, period);
    const listed = await allTransactions(asFinance, period);
    expect(exported.chunks).toBe(Math.ceil(listed.length / EXPORT_CHUNK_ROWS));
    expect(csvRows(exported.content).map((row) => row[1])).toEqual(listed.map((t) => t.id));
    expect(listed.length).toBeGreaterThan(LOAD);

    // Les totaux se recoupent toujours avec les soldes.
    const wallet = await asFinance(() => api.getPlatformWallet(WIDE));
    expect(wallet.balanced).toBe(true);
    expect((await balanceOf('ksp:service_revenue')) - revenueBefore).toBe(
      LOAD * 1000 + (LOAD / 4) * (0 + 1 + 2 + 3),
    );
    expect(wallet.totalRevenue?.amount).toBe(
      (await balanceOf('ksp:service_revenue')) + (await balanceOf('ksp:commission')),
    );
    // Relevé du portefeuille : pagination stable sur un grand compte.
    const lines = new Set<string>();
    let cursor = '';
    let pages = 0;
    do {
      const page = await asFinance(() =>
        api.listPlatformWalletStatement({
          page: { limit: 100, cursor },
          activity: 'recovery',
          category: 'case_fee',
          from: '',
          to: '',
        }),
      );
      page.lines.forEach((line) => lines.add(line.entryId));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(lines.size).toBe(await count("activity = 'recovery' AND category = 'case_fee'"));
    expect(pages).toBe(Math.ceil(lines.size / 100));
  }, 180_000);
});
