import { runWithContext } from '@ksp/platform';
import { type RecoveryCaseRecord } from '../cases/ports';
import {
  caseWorld,
  createDraft,
  FILE_1,
  LEGAL_ID,
  OTHER_AGENT_ID,
  signMandate,
  SUPERVISOR_ID,
} from '../testing/case-scenarios';
import { AGENT_ID, asCreditor, asStaff, CREDITOR_ID, FINANCE_ID, NOW, rejection } from '../testing/fakes';
import { activeCase, debtorScope, moneyWorld, type MoneyWorld } from '../testing/money-scenarios';
import { withMoney } from './money-views';

/**
 * Retours des fronts (portail du créancier, back-office, espace du débiteur) : pièces lisibles par le
 * créancier et au back-office, état du mandat dans la liste, pages suivantes par identifiant, montant
 * abandonné d'une remise exécutée, pièces du débiteur limitées par session.
 */

function asOtherCreditor<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    {
      correlationId: 'c-test',
      callerService: 'gateway',
      user: {
        userId: '0192f1c4-0000-7000-8000-00000000c0ff',
        sessionId: 's-test',
        activeContext: 'personal',
        roles: [],
        mfa: false,
      },
    },
    fn,
  );
}

describe('pièces du dossier lues par le créancier et au back-office', () => {
  let world: MoneyWorld;
  let record: RecoveryCaseRecord;

  beforeEach(async () => {
    world = moneyWorld();
    record = await activeCase(world);
  });

  const mine = (caseDocumentId: string, caseId = record.id) =>
    asCreditor(() => world.useCases.getMyCaseDocumentUrl.execute({ caseId, caseDocumentId }));
  const staffRead = (userId: string, roles: string[], caseDocumentId: string, mfaAge = 60) =>
    asStaff(
      userId,
      roles,
      () => world.useCases.getCaseDocumentUrl.execute({ caseId: record.id, caseDocumentId }),
      mfaAge,
    );

  it('le créancier lit justificatifs et mandat signé de son dossier ; téléchargement tracé', async () => {
    const evidence = record.documents.find((document) => document.kind === 'evidence')!;
    const mandate = record.documents.find((document) => document.kind === 'mandate')!;
    expect(evidence.fileId).toBe(FILE_1);
    expect(await mine(evidence.id)).toEqual({
      url: `https://files.ksp.bj/read/${FILE_1}`,
      expiresAt: expect.any(String),
    });
    // Par l'identifiant du fichier, ou du document produit (version signée chez document).
    expect((await mine(FILE_1)).url).toContain(FILE_1);
    expect((await mine(mandate.id)).url).toBe(`https://files.ksp.bj/documents/${mandate.documentId}`);
    expect(world.deps.audit.entries.at(-1)).toMatchObject({
      actorId: CREDITOR_ID,
      action: 'creditor.document_downloaded',
      entityId: record.id,
      details: { caseDocumentId: mandate.id, kind: 'mandate' },
    });
  });

  it('refuse hors de ses dossiers et une pièce inconnue, sans indice', async () => {
    const evidence = record.documents.find((document) => document.kind === 'evidence')!;
    expect(
      await rejection(
        asOtherCreditor(() =>
          world.useCases.getMyCaseDocumentUrl.execute({ caseId: record.id, caseDocumentId: evidence.id }),
        ),
      ),
    ).toMatchObject({ code: 'RECOVERY_CASE_NOT_FOUND' });
    for (const unknown of ['0192f1c4-0000-7000-8000-00000000dead', 'pas-un-uuid', '']) {
      expect(await rejection(mine(unknown))).toMatchObject({ code: 'RECOVERY_CASE_NOT_FOUND' });
    }
    // Pièce d'un autre dossier du même créancier : introuvable dans celui-ci.
    const other = await activeCase(world, 'case-key-0002', {
      evidenceFileIds: ['0192f1c4-0000-7000-8000-0000000f0002'],
    });
    const foreign = other.documents.find((document) => document.kind === 'evidence')!;
    expect(await rejection(mine(foreign.id))).toMatchObject({ code: 'RECOVERY_CASE_NOT_FOUND' });
  });

  it('au back-office : lecteurs des dossiers, un chargé seul limité aux siens, double authentification', async () => {
    const evidence = record.documents.find((document) => document.kind === 'evidence')!;
    for (const [userId, roles] of [
      [SUPERVISOR_ID, ['recovery_supervisor']],
      [LEGAL_ID, ['legal_officer']],
      [FINANCE_ID, ['finance_officer']],
    ] as const) {
      expect((await staffRead(userId, [...roles], evidence.id)).url).toContain(FILE_1);
    }
    expect(world.deps.audit.entries.at(-1)).toMatchObject({
      actorId: FINANCE_ID,
      action: 'case.document_downloaded',
      details: { caseDocumentId: evidence.id, kind: 'evidence' },
    });
    // Dossier sans chargé : un chargé seul ne le voit pas.
    for (const agent of [AGENT_ID, OTHER_AGENT_ID]) {
      expect(await rejection(staffRead(agent, ['recovery_agent'], evidence.id))).toMatchObject({
        code: 'RECOVERY_CASE_NOT_FOUND',
      });
    }
    expect(await rejection(staffRead(SUPERVISOR_ID, ['cleaning_admin'], evidence.id))).toMatchObject({
      code: 'AUTH_FORBIDDEN',
    });
    expect(
      await rejection(staffRead(SUPERVISOR_ID, ['recovery_supervisor'], evidence.id, 13 * 3600)),
    ).toMatchObject({ code: 'AUTH_MFA_REQUIRED' });
  });

  it('fiche : montant abandonné d’une remise exécutée (`waived`), retiré du reste dû', async () => {
    const view = await asCreditor(() => world.useCases.getMyCase.execute({ caseId: record.id }));
    const plain = await world.useCases.addCaseMoney.execute(view);
    expect(plain.view.amounts).toMatchObject({ waived: 0, due: 750_000 });
    const settled = await withMoney(
      {
        ...world.deps,
        settlementTerms: {
          payable: async () => null,
          paid: async () => undefined,
          executed: async () => ({ id: '0192f1c4-0000-7000-8000-00000000500a', waived: 150_000 }),
        },
      } as Parameters<typeof withMoney>[0],
      view,
    );
    expect(settled.view.amounts).toMatchObject({ waived: 150_000, due: 600_000 });
  });

  it('pièces du débiteur : 10 au plus par session (contrat), 20 au plus par dossier', async () => {
    const scope = debtorScope(record);
    const upload = async (sessionStartedAt: Date) => {
      const slot = await world.useCases.createDebtorUpload.execute({
        ...scope,
        sessionStartedAt,
        fileName: 'piece.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1_000,
      });
      return world.useCases.completeDebtorUpload.execute({ ...scope, fileId: slot.fileId });
    };
    const first = new Date(NOW.getTime() - 60_000);
    for (let index = 0; index < 10; index += 1) await upload(first);
    expect(await rejection(upload(first))).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      message: expect.stringContaining('10 pièces au plus par session'),
    });
    // Nouvelle session (ouverte après ces envois) : 10 de plus, puis le plafond du dossier.
    world.deps.clock.current = new Date(NOW.getTime() + 3_600_000);
    const second = new Date(NOW.getTime() + 3_000_000);
    for (let index = 0; index < 10; index += 1) await upload(second);
    world.deps.clock.current = new Date(NOW.getTime() + 7_200_000);
    expect(await rejection(upload(new Date(NOW.getTime() + 7_000_000)))).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      message: expect.stringContaining('20 pièces au plus par dossier'),
    });
  });
});

describe('liste des dossiers du créancier : état du mandat et page suivante', () => {
  it('à préparer, à signer, signé ; curseur = identifiant du dernier dossier, UUID exigé', async () => {
    const world = caseWorld();
    const first = await createDraft(world);
    const second = await createDraft(world, 'case-key-0002', {
      evidenceFileIds: ['0192f1c4-0000-7000-8000-0000000f0002'],
    });
    const list = (page?: { limit?: number; cursor?: string }) =>
      asCreditor(() =>
        world.useCases.listMyCases.execute({
          statuses: [],
          stages: [],
          kinds: [],
          search: '',
          ...(page ? { page } : {}),
        }),
      );
    const status = async () =>
      Object.fromEntries((await list()).items.map((item) => [item.summary.id, item.summary.mandateStatus]));
    expect(await status()).toEqual({
      [first.view.record.id]: 'to_prepare',
      [second.view.record.id]: 'to_prepare',
    });
    await asCreditor(() =>
      world.useCases.prepareMandate.execute({ caseId: first.view.record.id, duplicatesAcknowledged: true }),
    );
    await signMandate(world, second.view.record.id);
    expect(await status()).toEqual({
      [first.view.record.id]: 'pending_signature',
      [second.view.record.id]: 'signed',
    });

    const page1 = await list({ limit: 1 });
    expect(page1.items.map((item) => item.summary.id)).toEqual([second.view.record.id]);
    expect(page1.nextCursor).toBe(second.view.record.id);
    const page2 = await list({ limit: 1, cursor: page1.nextCursor! });
    expect(page2.items.map((item) => item.summary.id)).toEqual([first.view.record.id]);
    expect(page2.nextCursor).toBeNull();
    expect(await rejection(list({ limit: 1, cursor: '2' }))).toMatchObject({
      code: 'RECOVERY_VALIDATION_FAILED',
      details: { field: 'page.cursor' },
    });
  });
});
