import { type ImportLineValues, type ImportRow } from '../../domain/import';
import { asOtherCreditor, caseWorld, type CaseWorld, FILE_1, FILE_2 } from '../testing/case-scenarios';
import { asCreditor, CREDITOR_ID, rejection } from '../testing/fakes';

const SHEET = '0192f1c4-0000-7000-8000-00000005ee71';

const values = (change: Partial<ImportLineValues>): ImportLineValues => ({
  debtorKind: 'company',
  debtorName: 'SARL Atlantique',
  debtorFirstNames: '',
  debtorIfu: '3201900000002',
  debtorPhone: '97000201',
  debtorEmail: '',
  debtorAddress: 'Ganhi, Cotonou',
  invoiceReference: 'A-1',
  amount: '100 000',
  dueDate: '2026-10-01',
  description: '',
  nature: '',
  ...change,
});

/** Tableur : deux débiteurs valides (trois factures), une ligne au téléphone faux, une ligne vide. */
const rows = (): ImportRow[] => [
  { row: 1, values: values({}) },
  { row: 2, values: values({ invoiceReference: 'A-2', amount: '50000' }) },
  {
    row: 3,
    values: values({
      debtorKind: 'person',
      debtorName: 'Dossou',
      debtorFirstNames: 'Koffi',
      debtorIfu: '',
      debtorPhone: '96000301',
      invoiceReference: 'B-1',
      amount: '80000',
    }),
  },
  {
    row: 4,
    values: values({
      debtorKind: 'person',
      debtorName: 'Agbo',
      debtorIfu: '',
      debtorPhone: '12',
      invoiceReference: 'C-1',
    }),
  },
  {
    row: 5,
    values: values({
      debtorKind: '',
      debtorName: '',
      debtorIfu: '',
      debtorPhone: '',
      debtorAddress: '',
      invoiceReference: '',
      amount: '',
      dueDate: '',
    }),
  },
];

describe('import de dossiers par tableur (R-SD-01, R-SD-02, UC-RC-02)', () => {
  let world: CaseWorld;

  beforeEach(() => {
    world = caseWorld();
    world.deps.spreadsheets.files.set(SHEET, rows());
  });

  const create = (key = 'import-key-001', fileId = SHEET) =>
    asCreditor(() =>
      world.useCases.createCaseImport.execute({
        idempotencyKey: key,
        kind: 'b2b',
        fileId,
        evidenceArchiveFileId: '',
      }),
    );

  it('contrôle chaque ligne sans rien créer ; rejeu de la même clé', async () => {
    const imported = await create();
    expect(imported.record).toMatchObject({ status: 'checked', kind: 'b2b', fileId: SHEET });
    expect(imported.record.lines.map((line) => [line.row, line.status])).toEqual([
      [1, 'valid'],
      [2, 'valid'],
      [3, 'valid'],
      [4, 'invalid'],
      [5, 'ignored'],
    ]);
    expect(imported.record.lines[3]!.errors).toEqual([{ field: 'debtor_phone', code: 'phone_invalid' }]);
    expect(imported.casesPlanned).toBe(2);
    expect(world.deps.spreadsheets.reads).toEqual([
      {
        fileId: SHEET,
        subject: { type: 'recovery_case_import', id: imported.record.id },
        ownerId: CREDITOR_ID,
      },
    ]);
    expect(world.deps.cases.cases.size).toBe(0);
    expect((await create()).record.id).toBe(imported.record.id);
    world.deps.spreadsheets.files.set(FILE_2, rows());
    expect((await rejection(create('import-key-001', FILE_2))).code).toBe('RECOVERY_IDEMPOTENCY_KEY_REUSED');
  });

  it('fichier illisible : RECOVERY_IMPORT_FILE_INVALID ; import d’un autre créancier : introuvable', async () => {
    expect((await rejection(create('import-key-002', FILE_1))).code).toBe('RECOVERY_IMPORT_FILE_INVALID');
    const imported = await create();
    const foreign = await rejection(
      asOtherCreditor(() => world.useCases.getCaseImport.execute({ importId: imported.record.id })),
    );
    expect(foreign.code).toBe('RECOVERY_IMPORT_NOT_FOUND');
  });

  it('corrige une ligne en erreur, en ignore une autre, puis confirme : un brouillon par débiteur', async () => {
    const imported = await create();
    const importId = imported.record.id;
    const fixed = await asCreditor(() =>
      world.useCases.updateCaseImportLine.execute({
        importId,
        row: 4,
        values: values({
          debtorKind: 'person',
          debtorName: 'Agbo',
          debtorIfu: '',
          debtorPhone: '0195000401',
          invoiceReference: 'C-1',
        }),
        ignore: false,
      }),
    );
    expect(fixed.record.lines[3]!.status).toBe('valid');
    expect(fixed.casesPlanned).toBe(3);
    const ignored = await asCreditor(() =>
      world.useCases.updateCaseImportLine.execute({ importId, row: 3, values: null, ignore: true }),
    );
    expect(ignored.record.lines[2]!.status).toBe('ignored');
    expect(ignored.casesPlanned).toBe(2);

    const confirmed = await asCreditor(() =>
      world.useCases.confirmCaseImport.execute({ importId, idempotencyKey: 'confirm-key-001' }),
    );
    expect(confirmed.record.status).toBe('confirmed');
    expect(confirmed.caseIds).toHaveLength(2);
    const drafts = confirmed.caseIds.map((id) => world.deps.cases.cases.get(id)!);
    expect(drafts.map((draft) => [draft.number, draft.source, draft.status, draft.principal])).toEqual([
      ['RC-000001', 'import', 'draft', 150_000],
      ['RC-000002', 'import', 'draft', 100_000],
    ]);
    expect(drafts[0]!.debtors[0]).toMatchObject({
      kind: 'company',
      legalName: 'SARL Atlantique',
      ifu: '3201900000002',
    });
    expect(drafts[0]!.debtors[0]!.contacts[0]!.value).toBe('+2290197000201');
    expect(drafts[0]!.claims.map((claim) => claim.reference)).toEqual(['A-1', 'A-2']);
    expect(drafts[0]!.importId).toBe(importId);
    expect(confirmed.record.lines.map((line) => line.caseId !== null)).toEqual([
      true,
      true,
      false,
      true,
      false,
    ]);
    // Rejeu : rien de plus ; une ligne ne se corrige plus.
    const again = await asCreditor(() =>
      world.useCases.confirmCaseImport.execute({ importId, idempotencyKey: 'confirm-key-001' }),
    );
    expect(again.caseIds).toEqual(confirmed.caseIds);
    expect(world.deps.cases.cases.size).toBe(2);
    const late = await rejection(
      asCreditor(() =>
        world.useCases.updateCaseImportLine.execute({ importId, row: 1, values: values({}), ignore: true }),
      ),
    );
    expect(late.code).toBe('RECOVERY_INVALID_TRANSITION');
  });

  it('un brouillon importé reçoit ses pièces créance par créance, puis le mandat groupé de son dépôt', async () => {
    const imported = await create();
    const confirmed = await asCreditor(() =>
      world.useCases.confirmCaseImport.execute({
        importId: imported.record.id,
        idempotencyKey: 'confirm-key-001',
      }),
    );
    // Les brouillons de l'import forment un dépôt groupé (50 dossiers au plus par dépôt).
    expect(confirmed.filingIds).toHaveLength(1);
    const filingId = confirmed.filingIds[0]!;
    const [caseId, otherId] = confirmed.caseIds as [string, string];
    expect(world.deps.cases.cases.get(caseId)!.filingId).toBe(filingId);
    expect(world.deps.filings.filings.get(filingId)).toMatchObject({
      number: 'DG-000001',
      source: 'import',
      importId: imported.record.id,
    });
    // Un dossier d'un dépôt se signe avec son dépôt.
    const alone = await rejection(
      asCreditor(() => world.useCases.prepareMandate.execute({ caseId, duplicatesAcknowledged: false })),
    );
    expect(alone).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION', details: { filingId } });
    const prepareFiling = () =>
      asCreditor(() =>
        world.useCases.prepareFilingMandate.execute({ filingId, duplicatesAcknowledged: false }),
      );
    expect(await rejection(prepareFiling())).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      details: { field: 'cases[0].evidenceFileIds' },
    });
    // Une pièce pour la facture A-1 seulement : A-2 reste sans preuve.
    const claims = world.deps.cases.cases.get(caseId)!.claims;
    const first = await asCreditor(() =>
      world.useCases.addCaseDocument.execute({
        caseId,
        fileId: FILE_1,
        label: 'Facture A-1',
        claimIds: [claims[0]!.id],
      }),
    );
    expect(first.claimIds).toEqual([claims[0]!.id]);
    expect(await rejection(prepareFiling())).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      details: { field: 'cases[0].claims[1].evidenceFileIds' },
    });
    // La même pièce sert aussi à la facture A-2 ; une créance inconnue est refusée.
    const unknown = await rejection(
      asCreditor(() =>
        world.useCases.addCaseDocument.execute({ caseId, fileId: FILE_1, label: '', claimIds: [otherId] }),
      ),
    );
    expect(unknown.details.field).toBe('claimIds[0]');
    const both = await asCreditor(() =>
      world.useCases.addCaseDocument.execute({
        caseId,
        fileId: FILE_1,
        label: '',
        claimIds: [claims[1]!.id],
      }),
    );
    expect(both.claimIds).toEqual([claims[0]!.id, claims[1]!.id]);
    expect(world.deps.cases.cases.get(caseId)!.documents).toHaveLength(1);
    // Sans créance désignée, la pièce vaut pour toutes celles du dossier.
    await asCreditor(() =>
      world.useCases.addCaseDocument.execute({ caseId: otherId, fileId: FILE_2, label: 'Facture B-1' }),
    );
    const prepared = await prepareFiling();
    expect(prepared.view).toMatchObject({ status: 'pending_signature', feeTotal: 20_000, feesFrozen: true });
    expect(prepared.view.cases.map((item) => item.fee)).toEqual([10_000, 10_000]);
  });
});
