import { asStaffNow } from '../testing/amicable-scenarios';
import { ADMIN_ID, rejection } from '../testing/fakes';
import {
  asLegal,
  asPartner,
  BAILIFF_USER_ID,
  caseOf,
  caseWithBailiff,
  LEGAL_OFFICER_ID,
  litigationWorld,
  type LitigationWorld,
} from '../testing/litigation-scenarios';

const FINANCE_ID = '0192f1c4-0000-7000-8000-00000000f0a1';

function setVisibility(world: LitigationWorld, caseId: string, caseDocumentId: string, visible: boolean) {
  return world.useCases.setDocumentPartnerVisibility.execute({ caseId, caseDocumentId, visible });
}

describe('pièces montrées au partenaire, pièce par pièce (R-AR-02, ADR-060 point 13)', () => {
  it('le juriste cache puis remontre une pièce : le partenaire le voit aussitôt, tracé au journal et à l’audit', async () => {
    const world = litigationWorld();
    const { record, assignment } = await caseWithBailiff(world);
    const mandate = record.documents.find((document) => document.kind === 'mandate')!;
    const quote = record.documents.find((document) => document.kind === 'fee_quote')!;
    expect(mandate.visibleToPartner).toBe(true);
    expect(quote.visibleToPartner).toBe(false);
    const seen = async () =>
      (
        await asPartner(BAILIFF_USER_ID, () =>
          world.useCases.getMyAssignment.execute({ assignmentId: assignment.assignment.id }),
        )
      ).documents.map((document) => document.id);

    const hidden = await asLegal(world, () => setVisibility(world, record.id, mandate.id, false));
    expect(hidden).toMatchObject({ id: mandate.id, visibleToPartner: false });
    expect(await seen()).not.toContain(mandate.id);

    const shared = await asLegal(world, () => setVisibility(world, record.id, quote.id.toUpperCase(), true));
    expect(shared).toMatchObject({ id: quote.id, visibleToPartner: true });
    expect(await seen()).toContain(quote.id);
    expect(caseOf(world, record.id).documents.find((d) => d.id === quote.id)?.visibleToPartner).toBe(true);

    const entries = world.deps.cases.evidence.filter((entry) => entry.action.startsWith('document.'));
    expect(entries.map((entry) => [entry.action, entry.actor, entry.internal])).toEqual([
      ['document.hidden_from_partner', { type: 'agent', id: LEGAL_OFFICER_ID }, false],
      ['document.shared_with_partner', { type: 'agent', id: LEGAL_OFFICER_ID }, false],
    ]);
    expect(entries[1]?.ref).toEqual(
      quote.documentId ? { type: 'document', id: quote.documentId } : { type: 'file', id: quote.fileId },
    );
    expect(world.deps.cases.audit.filter((entry) => entry.action.startsWith('document.'))).toEqual([
      expect.objectContaining({
        actorId: LEGAL_OFFICER_ID,
        action: 'document.hidden_from_partner',
        entityId: record.id,
        details: { documentId: mandate.id, kind: 'mandate', visible: false },
      }),
      expect.objectContaining({
        action: 'document.shared_with_partner',
        details: { documentId: quote.id, kind: 'fee_quote', visible: true },
      }),
    ]);

    // Rejouée dans le même état : la pièce telle quelle, sans nouvelle trace.
    const again = await asLegal(world, () => setVisibility(world, record.id, quote.id, true));
    expect(again.visibleToPartner).toBe(true);
    expect(world.deps.cases.evidence.filter((entry) => entry.action.startsWith('document.'))).toHaveLength(2);
  });

  it('juriste, administrateur du recouvrement et super administrateur ; refus aux autres rôles', async () => {
    const world = litigationWorld();
    const { record } = await caseWithBailiff(world);
    const evidence = record.documents.find((document) => document.kind === 'evidence')!;
    const as = (roles: string[], visible: boolean) =>
      asStaffNow(world, ADMIN_ID, roles, () => setVisibility(world, record.id, evidence.id, visible));
    expect(await as(['recovery_admin'], false)).toMatchObject({ visibleToPartner: false });
    expect(await as(['super_admin'], true)).toMatchObject({ visibleToPartner: true });
    for (const roles of [['recovery_agent'], ['recovery_supervisor'], ['finance_officer']]) {
      expect(await rejection(as(roles, false))).toMatchObject({ code: 'AUTH_FORBIDDEN' });
    }
    expect(
      await rejection(
        asStaffNow(world, FINANCE_ID, ['finance_officer'], () =>
          setVisibility(world, record.id, evidence.id, false),
        ),
      ),
    ).toMatchObject({ code: 'AUTH_FORBIDDEN' });
    // Montrer une pièce à un tiers : double authentification de moins de 10 minutes.
    const stale = await rejection(
      asStaffNow(world, LEGAL_OFFICER_ID, ['legal_officer'], () => {
        world.deps.clock.current = new Date(world.deps.clock.current.getTime() + 11 * 60_000);
        return setVisibility(world, record.id, evidence.id, false);
      }),
    );
    expect(stale).toMatchObject({ code: 'AUTH_MFA_REQUIRED' });
    expect(caseOf(world, record.id).documents.find((d) => d.id === evidence.id)?.visibleToPartner).toBe(true);
  });

  it('pièce inconnue ou d’un autre dossier : introuvable ; dossier clos : refusé ; écriture concurrente : rien', async () => {
    const world = litigationWorld();
    const { record } = await caseWithBailiff(world);
    const evidence = record.documents.find((document) => document.kind === 'evidence')!;
    for (const id of ['inconnue', '0192f1c4-0000-7000-8000-0000000d0c99']) {
      expect(await rejection(asLegal(world, () => setVisibility(world, record.id, id, true)))).toMatchObject({
        code: 'RECOVERY_CASE_NOT_FOUND',
      });
    }
    world.litigation.staleCommits = 1;
    expect(
      await rejection(asLegal(world, () => setVisibility(world, record.id, evidence.id, false))),
    ).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION' });
    expect(caseOf(world, record.id).documents.find((d) => d.id === evidence.id)?.visibleToPartner).toBe(true);

    world.deps.cases.cases.get(record.id)!.status = 'closed';
    expect(
      await rejection(asLegal(world, () => setVisibility(world, record.id, evidence.id, false))),
    ).toMatchObject({ code: 'RECOVERY_INVALID_TRANSITION' });
    // Déjà dans l'état demandé : rendue telle quelle, même sur un dossier clos.
    expect(await asLegal(world, () => setVisibility(world, record.id, evidence.id, true))).toMatchObject({
      visibleToPartner: true,
    });
  });
});
