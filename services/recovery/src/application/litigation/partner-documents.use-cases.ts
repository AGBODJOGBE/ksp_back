import { requireCaseInScope } from '../cases/case-access';
import { CaseErrors } from '../cases/case-errors';
import { UUID } from '../cases/case-input';
import { agentActor, evidenceEntry } from '../cases/case-rules';
import { requireCaseId } from '../cases/creditor-cases.use-cases';
import { type CaseDocumentData, noChanges } from '../cases/ports';
import { CRITICAL_MFA_SECONDS, requireStaff } from '../shared/access';
import { type LitigationDeps, noLitigationWrites } from './litigation.ports';
import { commitLitigation, LEGAL_ROLES, LitigationErrors } from './litigation-rules';

/**
 * Pièce du dossier montrée au partenaire ou cachée, pièce par pièce, par le juriste (R-AR-02, ADR-060
 * point 13) : l'assignation montre d'office les pièces de la mission (R-HU-03), le juriste ajuste
 * ensuite. Le partenaire assigné voit le changement aussitôt (GetMyAssignment lit l'indicateur). Rejouée
 * dans le même état : la pièce telle quelle, sans nouvelle trace. Jamais le libellé de la pièce au
 * journal : il est saisi librement.
 */
export class SetDocumentPartnerVisibilityUseCase {
  constructor(private readonly deps: LitigationDeps) {}

  async execute(input: {
    caseId: string;
    caseDocumentId: string;
    visible: boolean;
  }): Promise<CaseDocumentData> {
    const now = this.deps.clock.now();
    const staff = requireStaff(LEGAL_ROLES, CRITICAL_MFA_SECONDS, now.getTime());
    const record = requireCaseInScope(await this.deps.cases.find(requireCaseId(input.caseId)), staff);
    const documentId = (input.caseDocumentId ?? '').toLowerCase();
    const document = UUID.test(documentId)
      ? record.documents.find((candidate) => candidate.id === documentId)
      : undefined;
    if (!document) throw LitigationErrors.documentNotFound();
    const visible = input.visible === true;
    if (document.visibleToPartner === visible) return document;
    if (record.status !== 'active' && record.status !== 'suspended') {
      throw CaseErrors.invalidTransition(
        record.status,
        'Les pièces se montrent au partenaire sur un dossier en cours de recouvrement.',
        record.stage,
      );
    }
    const action = visible ? 'document.shared_with_partner' : 'document.hidden_from_partner';
    const changes = noChanges();
    changes.evidence.push(
      evidenceEntry(this.deps.ids, record, now, agentActor(staff.userId), {
        action,
        kind: 'document',
        summary: visible
          ? 'Pièce rendue visible du partenaire par le juriste'
          : 'Pièce retirée de la vue du partenaire par le juriste',
        ...(document.fileId
          ? { ref: { type: 'file' as const, id: document.fileId } }
          : document.documentId
            ? { ref: { type: 'document' as const, id: document.documentId } }
            : {}),
      }),
    );
    changes.audit.push({
      actorId: staff.userId,
      action,
      entityType: 'recovery_case',
      entityId: record.id,
      at: now,
      details: { documentId: document.id, kind: document.kind, visible },
    });
    const litigation = noLitigationWrites();
    litigation.documentVisibility.push({ documentId: document.id, visible });
    await commitLitigation(this.deps, { touch: { caseId: record.id, at: now }, changes, litigation });
    return { ...document, visibleToPartner: visible };
  }
}
