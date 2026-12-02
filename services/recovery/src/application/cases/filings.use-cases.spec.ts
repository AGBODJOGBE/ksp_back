import { type CaseInputData } from './case-input';
import {
  asOtherCreditor,
  caseInput,
  caseWorld,
  type CaseWorld,
  FILE_1,
  FILE_2,
  FILE_3,
  SUPERVISOR_ID,
} from '../testing/case-scenarios';
import { asCreditor, asStaff, CREDITOR_ID, NOW, rejection } from '../testing/fakes';
import { caseFeeKey, filingFeeKey } from './case-fees';
import { GROUP_MANDATE_TEMPLATE } from './filings.use-cases';

const FILE_4 = '0192f1c4-0000-7000-8000-0000000f0004';
const FILE_5 = '0192f1c4-0000-7000-8000-0000000f0005';
const DAY = 86_400_000;

/** Dossier A : société, deux factures (750 000 FCFA) prouvées par une seule pièce. */
const caseA = (): CaseInputData =>
  caseInput({
    claims: [
      {
        reference: 'F-2026-001',
        amount: 300_000,
        dueDate: '2026-09-30',
        description: 'Livraison de ciment',
        evidenceFileIds: [FILE_1],
      },
      {
        reference: 'F-2026-002',
        amount: 450_000,
        dueDate: '2026-10-15',
        description: '',
        evidenceFileIds: [FILE_1],
      },
    ],
    evidenceFileIds: [FILE_1],
  });

/** Dossier B : un prêt (200 000 FCFA), débiteur principal, codébiteur et caution de la même dette. */
const caseB = (): CaseInputData =>
  caseInput({
    kind: 'b2c',
    nature: 'loan',
    debtors: [
      {
        kind: 'person',
        role: 'main',
        firstNames: 'Koffi',
        lastName: 'Dossou',
        legalName: '',
        ifu: '',
        rccm: '',
        representativeName: '',
        phones: ['+22996000301'],
        emails: [],
        address: '',
        communeKey: 'porto-novo',
      },
      {
        kind: 'person',
        role: 'co_debtor',
        firstNames: 'Afi',
        lastName: 'Dossou',
        legalName: '',
        ifu: '',
        rccm: '',
        representativeName: '',
        phones: ['+22996000302'],
        emails: [],
        address: '',
        communeKey: '',
      },
      {
        kind: 'person',
        role: 'guarantor',
        firstNames: 'Paul',
        lastName: 'Hounsou',
        legalName: '',
        ifu: '',
        rccm: '',
        representativeName: '',
        phones: ['+22996000303'],
        emails: [],
        address: '',
        communeKey: '',
      },
    ],
    claims: [
      {
        reference: 'PRET-7',
        amount: 200_000,
        dueDate: '2026-08-31',
        description: '',
        evidenceFileIds: [FILE_2],
      },
    ],
    evidenceFileIds: [FILE_2],
  });

/** Dossier C : grosse créance (2 500 000 FCFA), deux factures, chacune sa pièce. */
const caseC = (): CaseInputData =>
  caseInput({
    debtors: [
      {
        ...caseInput().debtors[0]!,
        legalName: 'SA Lagune Transports',
        ifu: '3201900000077',
        phones: ['+22997000777'],
        emails: [],
      },
    ],
    claims: [
      {
        reference: 'LT-1',
        amount: 1_500_000,
        dueDate: '2026-07-31',
        description: '',
        evidenceFileIds: [FILE_3],
      },
      {
        reference: 'LT-2',
        amount: 1_000_000,
        dueDate: '2026-08-31',
        description: '',
        evidenceFileIds: [FILE_4],
      },
    ],
    evidenceFileIds: [FILE_3, FILE_4],
  });

describe('dépôt groupé (ADR-060, complément du 2026-12-01)', () => {
  let world: CaseWorld;
  let events = 0;

  beforeEach(() => {
    world = caseWorld();
  });

  const createFiling = (cases: CaseInputData[] = [caseA(), caseB(), caseC()], key = 'filing-key-001') =>
    asCreditor(() => world.useCases.createCaseFiling.execute({ idempotencyKey: key, cases }));
  const prepare = (filingId: string, duplicatesAcknowledged = false) =>
    asCreditor(() => world.useCases.prepareFilingMandate.execute({ filingId, duplicatesAcknowledged }));
  const sign = (filingId: string, documentId: string) => {
    events += 1;
    return world.useCases.recordFilingSignature.execute({
      eventId: `0192f1c4-0000-7000-8000-${events.toString(16).padStart(12, '0')}`,
      documentId,
      template: GROUP_MANDATE_TEMPLATE,
      producerService: 'recovery',
      subjectType: 'recovery_case_filing',
      subjectId: filingId,
      signerUserId: CREDITOR_ID,
      signedAt: NOW.toISOString(),
    });
  };
  const pay = (filingId: string, key = 'pay-filing-001') =>
    asCreditor(() => world.useCases.payFilingFee.execute({ filingId, idempotencyKey: key }));
  const signedFiling = async (cases?: CaseInputData[]) => {
    const created = await createFiling(cases);
    const filingId = created.view.filing.id;
    const prepared = await prepare(filingId);
    expect(await sign(filingId, prepared.documentId)).toBe('recorded');
    return { filingId, caseIds: created.view.cases.map((item) => item.record.id), prepared };
  };

  it('dépôt de 3 dossiers : un mandat, un code, un seul débit pour la somme des frais', async () => {
    const created = await createFiling();
    const view = created.view;
    expect(created.created).toBe(true);
    expect(view).toMatchObject({
      status: 'draft',
      feesFrozen: false,
      feeTotal: 85_000,
      filing: { number: 'DG-000001', source: 'form', creditor: { type: 'user', id: CREDITOR_ID } },
    });
    expect(view.feeNotice).toContain('Frais d’étude du dossier, non remboursables');
    // Estimation par dossier (règle de chacun) et total.
    expect(view.cases.map((item) => [item.record.number, item.record.status, item.due, item.fee])).toEqual([
      ['RC-000001', 'draft', 750_000, 25_000],
      ['RC-000002', 'draft', 200_000, 10_000],
      ['RC-000003', 'draft', 2_500_000, 50_000],
    ]);
    const [a, b, c] = view.cases.map((item) => item.record);
    expect(a!.filingId).toBe(view.filing.id);
    // Une même pièce prouve les deux créances du dossier A ; chaque pièce rattachée à son dossier.
    expect(a!.claims.map((claim) => claim.evidenceFileIds)).toEqual([[FILE_1], [FILE_1]]);
    expect(c!.claims.map((claim) => claim.evidenceFileIds)).toEqual([[FILE_3], [FILE_4]]);
    expect(b!.debtors.map((debtor) => debtor.role)).toEqual(['main', 'co_debtor', 'guarantor']);
    expect(world.files.subjects.get(FILE_4)).toEqual({ type: 'recovery_case', id: c!.id });

    // Mandat groupé : un seul document qui liste les trois dossiers, une seule demande de signature.
    const prepared = await prepare(view.filing.id);
    expect(prepared.view).toMatchObject({ status: 'pending_signature', feesFrozen: true, feeTotal: 85_000 });
    expect(world.documents.generated.size).toBe(1);
    const [generated] = [...world.documents.generated.values()];
    expect(generated!.variables).toMatchObject({
      filingReference: 'DG-000001',
      cases: [
        { caseReference: 'RC-000001', fees: { fixedFee: 25_000, successFeePercent: 10 } },
        { caseReference: 'RC-000002', debtor: { name: 'Koffi Dossou' }, fees: { fixedFee: 10_000 } },
        { caseReference: 'RC-000003', claim: { principal: 2_500_000, evidenceCount: 2 } },
      ],
    });
    expect([...world.documents.signatures.values()]).toEqual([
      expect.objectContaining({ notice: 'code', userId: CREDITOR_ID, documentId: prepared.documentId }),
    ]);
    // Chaque dossier garde sa tarification figée et la référence du mandat.
    for (const record of prepared.view.cases.map((item) => item.record)) {
      expect(record.mandate).toEqual({
        documentId: prepared.documentId,
        signatureRequestId: prepared.signatureRequestId,
        signedAt: null,
      });
      expect(record.pricing).toMatchObject({ feeRuleVersion: 1, studyFeeRuleId: null });
    }
    // Rejeu : même mandat, aucune nouvelle demande.
    const again = await prepare(view.filing.id);
    expect(again.signatureRequestId).toBe(prepared.signatureRequestId);
    expect(world.documents.signatures.size).toBe(1);

    // Le dossier seul ne se signe ni ne se paie hors de son dépôt.
    const alone = await rejection(
      asCreditor(() => world.useCases.payCaseFee.execute({ caseId: a!.id, idempotencyKey: 'pay-alone-001' })),
    );
    expect(alone).toMatchObject({
      code: 'RECOVERY_INVALID_TRANSITION',
      details: { filingId: view.filing.id },
    });
    // Payer avant la signature : refusé.
    expect((await rejection(pay(view.filing.id))).code).toBe('RECOVERY_MANDATE_NOT_SIGNED');

    // Un seul code signe tout le dépôt.
    expect(await sign(view.filing.id, prepared.documentId)).toBe('recorded');
    const signed = await asCreditor(() => world.useCases.getCaseFiling.execute({ filingId: view.filing.id }));
    expect(signed.status).toBe('awaiting_fee');
    for (const record of signed.cases.map((item) => item.record)) {
      expect(record.status).toBe('awaiting_fee');
      expect(record.documents.filter((document) => document.kind === 'mandate')).toEqual([
        expect.objectContaining({ documentId: prepared.documentId }),
      ]);
    }

    // Un seul débit : la somme des frais.
    world.wallet.balances.set(CREDITOR_ID, 100_000);
    const paid = await pay(view.filing.id);
    expect(paid.status).toBe('submitted');
    expect([...world.wallet.debits.entries()]).toEqual([
      [
        filingFeeKey(view.filing.id),
        expect.objectContaining({
          amount: 85_000,
          objectType: 'recovery_case_fee',
          objectId: view.filing.id,
          description: 'Frais de dossier — dépôt DG-000001 (3 dossiers)',
        }),
      ],
    ]);
    expect(world.wallet.balances.get(CREDITOR_ID)).toBe(15_000);
    const debit = world.wallet.debits.get(filingFeeKey(view.filing.id))!;
    expect(paid.filing.fee).toMatchObject({
      paidAt: NOW,
      debitTransactionId: debit.transactionId,
      total: 85_000,
    });
    for (const record of paid.cases.map((item) => item.record)) {
      expect(record).toMatchObject({
        status: 'under_review',
        submittedAt: NOW,
        fee: { paidAt: NOW, debitTransactionId: debit.transactionId },
      });
      expect(record.score).not.toBeNull();
    }
    expect(world.deps.cases.events.map((event) => event.type)).toEqual([
      'recovery.case.submitted',
      'recovery.case.submitted',
      'recovery.case.submitted',
    ]);
    // Aucune donnée personnelle dans le libellé du débit, les événements ni le journal.
    const exposed = JSON.stringify([debit.description, world.deps.cases.events, world.deps.cases.evidence]);
    expect(exposed).not.toMatch(/Négoce|Dossou|Hounsou|Lagune|96000301|97000101/);

    // Rejeu (autre clé du client) : même dépôt, aucun second débit.
    const replay = await pay(view.filing.id, 'pay-filing-002');
    expect(replay.status).toBe('submitted');
    expect(world.wallet.debits.size).toBe(1);
    expect(world.wallet.balances.get(CREDITOR_ID)).toBe(15_000);
  });

  it('solde insuffisant : le message donne le montant à ajouter, rien n’est débité, rejeu après recharge', async () => {
    const { filingId } = await signedFiling();
    world.wallet.balances.set(CREDITOR_ID, 50_000);
    const error = await rejection(pay(filingId));
    expect(error).toMatchObject({
      code: 'RECOVERY_INSUFFICIENT_FUNDS',
      details: { missing: { amount: 35_000, currency: 'XOF' }, balance: { amount: 50_000 } },
    });
    expect((error as unknown as Error).message).toContain('il manque 35');
    expect(world.wallet.debits.size).toBe(0);
    expect(world.deps.filings.filings.get(filingId)!.fee.debitAttemptedAt).toBeNull();
    world.wallet.balances.set(CREDITOR_ID, 85_000);
    expect((await pay(filingId)).status).toBe('submitted');
    expect(world.wallet.balances.get(CREDITOR_ID)).toBe(0);
  });

  it('écriture concurrente sur un dossier du dépôt : réécrit avec le débit unique, jamais rendu (défaut 3)', async () => {
    const { filingId, caseIds } = await signedFiling();
    world.wallet.balances.set(CREDITOR_ID, 85_000);
    const debit = world.wallet.debit.bind(world.wallet);
    world.wallet.debit = async (input) => {
      const result = await debit(input);
      world.deps.cases.cases.get(caseIds[0]!)!.version += 1; // pièce ajoutée pendant le paiement
      return result;
    };
    // Avant la revue : 85 000 FCFA rendus, puis WALLET_DEBIT_REFUNDED à chaque nouvel essai.
    expect((await pay(filingId)).status).toBe('submitted');
    expect(world.wallet.refunds.size).toBe(0);
    expect(world.wallet.debits.size).toBe(1);
    expect(world.wallet.balances.get(CREDITOR_ID)).toBe(0);
    expect(caseIds.map((id) => world.deps.cases.cases.get(id)!.status)).toEqual(
      caseIds.map(() => 'under_review'),
    );
  });

  it('un dossier refusé du dépôt : ses frais d’étude restent acquis, les autres poursuivent', async () => {
    const { filingId, caseIds } = await signedFiling();
    world.wallet.balances.set(CREDITOR_ID, 85_000);
    await pay(filingId);
    const asSupervisor = <T>(fn: () => Promise<T>) => asStaff(SUPERVISOR_ID, ['recovery_supervisor'], fn);
    const rejected = await asSupervisor(() =>
      world.useCases.assessCase.execute({
        caseId: caseIds[1]!,
        idempotencyKey: 'assess-reject-001',
        decision: 'reject',
        note: 'Créance prescrite',
        agentUserId: '',
        rejectionReason: 'prescribed',
      }),
    );
    expect(rejected.record).toMatchObject({ status: 'rejected', fee: { amount: 10_000, refundedAt: null } });
    const accepted = await asSupervisor(() =>
      world.useCases.assessCase.execute({
        caseId: caseIds[0]!,
        idempotencyKey: 'assess-accept-001',
        decision: 'accept',
        note: '',
        agentUserId: '',
        rejectionReason: '',
      }),
    );
    expect(accepted.record).toMatchObject({ status: 'active', stage: 'notice' });
    expect(world.wallet.refunds.size).toBe(0);
    expect(world.wallet.debits.size).toBe(1);
    expect(world.wallet.balances.get(CREDITOR_ID)).toBe(0);
    expect(
      world.deps.cases.events.find((event) => event.type === 'recovery.case.rejected')!.payload,
    ).toMatchObject({
      refundedAmount: { amount: 0, currency: 'XOF' },
    });
    expect(world.deps.cases.cases.get(caseIds[2]!)!.status).toBe('under_review');
  });

  it('rejeu avec un barème par défaut du créancier : même dépôt et même dossier, sans faux conflit', async () => {
    const scale = {
      acceptsPaymentPlan: true,
      maxDurationMonths: 4,
      minFirstPaymentBps: 1_000,
      firstPaymentWithinDays: 15,
      minInstallment: 10_000,
      maxDiscountBps: 0,
    };
    await world.deps.preferences.save(
      { type: 'user', id: CREDITOR_ID },
      { b2bScale: scale, b2cScale: scale, notifyUserIds: [] },
      CREDITOR_ID,
      NOW,
    );
    const filing = await createFiling([caseA()]);
    expect(filing.view.cases[0]!.record.planScale).toEqual(scale);
    expect((await createFiling([caseA()])).created).toBe(false);
    const single = () =>
      asCreditor(() =>
        world.useCases.createCase.execute({
          idempotencyKey: 'case-scale-001',
          input: caseInput({ evidenceFileIds: [FILE_5] }),
        }),
      );
    await single();
    expect((await single()).created).toBe(false);
  });

  it('import de plus de 50 débiteurs : découpé en dépôts de 50 dossiers au plus, dans l’ordre des lignes', async () => {
    const SHEET = '0192f1c4-0000-7000-8000-00000005ee73';
    world.deps.spreadsheets.files.set(
      SHEET,
      Array.from({ length: 51 }, (_, index) => ({
        row: index + 1,
        values: {
          debtorKind: 'company',
          debtorName: `SARL Client ${index + 1}`,
          debtorFirstNames: '',
          debtorIfu: `32019000${String(10_000 + index)}`,
          debtorPhone: `9700${String(1_000 + index)}`,
          debtorEmail: '',
          debtorAddress: '',
          invoiceReference: `C-${index + 1}`,
          amount: '100000',
          dueDate: '2026-10-01',
          description: '',
          nature: '',
        },
      })),
    );
    const imported = await asCreditor(() =>
      world.useCases.createCaseImport.execute({
        idempotencyKey: 'import-key-051',
        kind: 'b2b',
        fileId: SHEET,
        evidenceArchiveFileId: '',
      }),
    );
    expect(imported.casesPlanned).toBe(51);
    const confirmed = await asCreditor(() =>
      world.useCases.confirmCaseImport.execute({
        importId: imported.record.id,
        idempotencyKey: 'confirm-051',
      }),
    );
    expect(confirmed.filingIds).toHaveLength(2);
    const sizes = confirmed.filingIds.map(
      (filingId) =>
        [...world.deps.cases.cases.values()].filter((record) => record.filingId === filingId).length,
    );
    expect(sizes).toEqual([50, 1]);
    expect(world.deps.cases.cases.get(confirmed.caseIds[50]!)!.filingId).toBe(confirmed.filingIds[1]);
  });

  it('rejeu de la création sans doublon ; autre saisie avec la même clé refusée ; autre créancier : 404', async () => {
    const first = await createFiling();
    const again = await createFiling();
    expect(again.created).toBe(false);
    expect(again.view.filing.id).toBe(first.view.filing.id);
    expect(world.deps.cases.cases.size).toBe(3);
    expect(world.deps.filings.filings.size).toBe(1);
    const other = await rejection(createFiling([caseA(), caseB()]));
    expect(other.code).toBe('RECOVERY_IDEMPOTENCY_KEY_REUSED');
    const foreign = await rejection(
      asOtherCreditor(() => world.useCases.getCaseFiling.execute({ filingId: first.view.filing.id })),
    );
    expect(foreign.code).toBe('RECOVERY_FILING_NOT_FOUND');
  });

  describe('pièces et créances', () => {
    it('dépôt : pièce non rattachée, créance sans pièce, pièce de deux dossiers, plus de 50 dossiers refusés', async () => {
      const unlinked = await rejection(
        createFiling([caseA(), { ...caseB(), evidenceFileIds: [FILE_2, FILE_5] }]),
      );
      expect(unlinked).toMatchObject({
        code: 'RECOVERY_VALIDATION_FAILED',
        details: { field: 'cases[1].evidenceFileIds[1]' },
      });
      const noPiece = await rejection(
        createFiling([
          caseA(),
          { ...caseB(), claims: caseB().claims.map((claim) => ({ ...claim, evidenceFileIds: [] })) },
        ]),
      );
      expect(noPiece.details.field).toBe('cases[1].claims[0].evidenceFileIds');
      const shared = await rejection(
        createFiling([
          caseA(),
          {
            ...caseB(),
            claims: caseB().claims.map((claim) => ({ ...claim, evidenceFileIds: [FILE_1] })),
            evidenceFileIds: [FILE_1],
          },
        ]),
      );
      expect(shared.details.field).toBe('cases[1].evidenceFileIds');
      const tooMany = await rejection(createFiling(Array.from({ length: 51 }, caseA)));
      expect(tooMany.details.field).toBe('cases');
      const empty = await rejection(createFiling([]));
      expect(empty.details.field).toBe('cases');
      const invalid = await rejection(createFiling([caseA(), { ...caseB(), kind: 'rent' }]));
      expect(invalid.details.field).toBe('cases[1].kind');
      const small = await rejection(
        createFiling([
          {
            ...caseB(),
            claims: [
              {
                reference: 'P-1',
                amount: 1_000,
                dueDate: '2026-08-31',
                description: '',
                evidenceFileIds: [FILE_2],
              },
            ],
          },
        ]),
      );
      expect(small).toMatchObject({ code: 'RECOVERY_AMOUNT_BELOW_MINIMUM', details: { field: 'cases[0]' } });
      expect(world.deps.cases.cases.size).toBe(0);
    });

    it('formulaire d’un dossier : sans rattachement, chaque pièce vaut pour toutes les créances (compatibilité)', async () => {
      const legacy = await asCreditor(() =>
        world.useCases.createCase.execute({
          idempotencyKey: 'case-legacy-001',
          input: caseInput({ evidenceFileIds: [FILE_1, FILE_2] }),
        }),
      );
      expect(legacy.view.record.claims.map((claim) => claim.evidenceFileIds)).toEqual([
        [FILE_1, FILE_2],
        [FILE_1, FILE_2],
      ]);
      // Rattachement partiel : la pièce oubliée est signalée.
      const partial = await rejection(
        asCreditor(() =>
          world.useCases.createCase.execute({
            idempotencyKey: 'case-linked-001',
            input: { ...caseA(), evidenceFileIds: [FILE_1, FILE_3] },
          }),
        ),
      );
      expect(partial).toMatchObject({
        code: 'RECOVERY_VALIDATION_FAILED',
        details: { field: 'evidenceFileIds[1]' },
      });
      const missing = await rejection(
        asCreditor(() =>
          world.useCases.createCase.execute({
            idempotencyKey: 'case-linked-002',
            input: {
              ...caseA(),
              claims: [caseA().claims[0]!, { ...caseA().claims[1]!, evidenceFileIds: [] }],
            },
          }),
        ),
      );
      expect(missing.details.field).toBe('claims[1].evidenceFileIds');
      // Pièce ajoutée plus tard sans créance désignée : elle vaut pour toutes.
      const added = await asCreditor(() =>
        world.useCases.addCaseDocument.execute({
          caseId: legacy.view.record.id,
          fileId: FILE_3,
          label: 'Avoir',
        }),
      );
      expect(added.claimIds).toEqual(legacy.view.record.claims.map((claim) => claim.id));
    });
  });

  it('dossier modifié après le mandat préparé : le mandat groupé est à refaire, l’ancienne signature ignorée', async () => {
    const created = await createFiling([caseA(), caseB()]);
    const filingId = created.view.filing.id;
    const first = await prepare(filingId);
    const caseId = created.view.cases[1]!.record.id;
    await asCreditor(() =>
      world.useCases.updateCase.execute({
        caseId,
        input: {
          ...caseB(),
          claims: [{ ...caseB().claims[0]!, amount: 250_000 }],
        },
        completionNote: '',
      }),
    );
    const stale = await asCreditor(() => world.useCases.getCaseFiling.execute({ filingId }));
    expect(stale).toMatchObject({ status: 'draft', feesFrozen: false });
    expect(await sign(filingId, first.documentId)).toBe('ignored');
    expect(world.deps.cases.cases.get(caseId)!.status).toBe('draft');
    const second = await prepare(filingId);
    expect(second.documentId).not.toBe(first.documentId);
    expect(await sign(filingId, second.documentId)).toBe('recorded');
    // Même événement reçu deux fois : rien de plus.
    events -= 1;
    expect(await sign(filingId, second.documentId)).toBe('ignored');
    expect(world.deps.cases.cases.get(caseId)!.status).toBe('awaiting_fee');
  });

  it('dossiers semblables hors du dépôt : signalés par dossier, à confirmer avant le mandat', async () => {
    await asCreditor(() =>
      world.useCases.createCase.execute({
        idempotencyKey: 'case-alone-0001',
        input: caseInput({ evidenceFileIds: [FILE_5] }),
      }),
    );
    const created = await createFiling([caseA(), caseB()]);
    expect(created.view.cases.map((item) => item.duplicates)).toEqual([['RC-000001'], []]);
    const error = await rejection(prepare(created.view.filing.id));
    expect(error).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      details: {
        field: 'duplicatesAcknowledged',
        duplicates: ['RC-000001'],
        byCase: [{ caseNumber: 'RC-000002', duplicates: ['RC-000001'] }],
      },
    });
    expect((await prepare(created.view.filing.id, true)).view.status).toBe('pending_signature');
  });

  it('import tableur confirmé : ses brouillons forment un dépôt signé et payé en une fois', async () => {
    const SHEET = '0192f1c4-0000-7000-8000-00000005ee72';
    const row = (n: number, change: Record<string, string>) => ({
      row: n,
      values: {
        debtorKind: 'company',
        debtorName: 'SARL Atlantique',
        debtorFirstNames: '',
        debtorIfu: '3201900000002',
        debtorPhone: '97000201',
        debtorEmail: '',
        debtorAddress: '',
        invoiceReference: 'A-1',
        amount: '100000',
        dueDate: '2026-10-01',
        description: '',
        nature: '',
        ...change,
      },
    });
    world.deps.spreadsheets.files.set(SHEET, [
      row(1, {}),
      row(2, {
        debtorName: 'SARL Golfe',
        debtorIfu: '3201900000003',
        debtorPhone: '97000202',
        invoiceReference: 'B-1',
        amount: '600000',
      }),
    ]);
    const imported = await asCreditor(() =>
      world.useCases.createCaseImport.execute({
        idempotencyKey: 'import-key-777',
        kind: 'b2b',
        fileId: SHEET,
        evidenceArchiveFileId: '',
      }),
    );
    const confirmed = await asCreditor(() =>
      world.useCases.confirmCaseImport.execute({
        importId: imported.record.id,
        idempotencyKey: 'confirm-777',
      }),
    );
    expect(confirmed.filingIds).toHaveLength(1);
    const filingId = confirmed.filingIds[0]!;
    // Les pièces se déposent avant l'envoi, comme aujourd'hui.
    await asCreditor(() =>
      world.useCases.addCaseDocument.execute({ caseId: confirmed.caseIds[0]!, fileId: FILE_1, label: 'A-1' }),
    );
    await asCreditor(() =>
      world.useCases.addCaseDocument.execute({ caseId: confirmed.caseIds[1]!, fileId: FILE_2, label: 'B-1' }),
    );
    const prepared = await prepare(filingId);
    expect(prepared.view.feeTotal).toBe(35_000);
    expect(await sign(filingId, prepared.documentId)).toBe('recorded');
    world.wallet.balances.set(CREDITOR_ID, 35_000);
    const paid = await pay(filingId);
    expect(paid.status).toBe('submitted');
    expect(paid.cases.map((item) => item.record.status)).toEqual(['under_review', 'under_review']);
    expect(world.wallet.debits.size).toBe(1);
    expect(world.documents.signatures.size).toBe(1);
    // Relu, l'import cite son dépôt.
    const again = await asCreditor(() =>
      world.useCases.getCaseImport.execute({ importId: imported.record.id }),
    );
    expect(again.filingIds).toEqual([filingId]);
  });

  it('tâche des échéances : débit sans réponse rapproché ; dépôt non payé supprimé avec ses dossiers', async () => {
    const later = (days: number) => {
      world.deps.clock.current = new Date(NOW.getTime() + days * DAY);
    };
    // Dépôt 1 : le débit a abouti chez wallet mais la réponse s'est perdue.
    const reconciled = await signedFiling([caseA()]);
    world.wallet.balances.set(CREDITOR_ID, 25_000);
    await world.wallet.debit({
      holder: { type: 'user', id: CREDITOR_ID },
      amount: 25_000,
      objectType: 'recovery_case_fee',
      objectId: reconciled.filingId,
      idempotencyKey: filingFeeKey(reconciled.filingId),
      description: 'Frais de dossier — dépôt DG-000001 (1 dossier)',
    });
    world.deps.filings.filings.get(reconciled.filingId)!.fee.debitAttemptedAt = NOW;
    // Dépôt 2 : jamais payé.
    const created = await createFiling([caseB(), caseC()], 'filing-key-002');
    const abandoned = created.view.filing.id;
    later(8);
    const report = await world.useCases.watchCaseDeadlines.execute();
    expect(report).toEqual({ deleted: 2, reconciled: 1, closed: 0, failed: 0 });
    expect(world.deps.cases.cases.get(reconciled.caseIds[0]!)!.status).toBe('under_review');
    expect(world.wallet.debits.size).toBe(1);
    expect(world.deps.filings.filings.has(abandoned)).toBe(false);
    expect(created.view.cases.every((item) => !world.deps.cases.cases.has(item.record.id))).toBe(true);
    expect(world.wallet.debits.has(caseFeeKey(reconciled.caseIds[0]!))).toBe(false);
  });
});
