import { requireCaseInScope } from '../cases/case-access';
import { CaseErrors } from '../cases/case-errors';
import { UUID } from '../cases/case-input';
import { requireCaseId } from '../cases/creditor-cases.use-cases';
import { DebtorLinks } from '../debtor-access/debtor-links.service';
import { BACKOFFICE_MFA_SECONDS, requireStaff } from '../shared/access';
import { type AmicableDeps } from './amicable.ports';
import { LINK_RENEWERS, optionalText, requireOpen } from './amicable-rules';

/**
 * Lien du débiteur remplacé à la demande du chargé (RenewDebtorLink, ADR-061 amendé) : chargé (ses
 * dossiers seulement), superviseur, administrateurs. L'ancien lien est révoqué avec ses sessions, le
 * nouveau part avec le prochain message au débiteur (SendDebtorMessage pour l'envoyer tout de suite).
 * Écrit au journal de preuve (raison du chargé comprise) et à l'audit ; jamais le jeton. Dossier actif
 * ou suspendu ; débiteur inconnu dans le dossier : `RECOVERY_CASE_NOT_FOUND`.
 */
export class RenewDebtorLinkUseCase {
  constructor(private readonly deps: AmicableDeps) {}

  async execute(input: {
    caseId: string;
    debtorId: string;
    reason: string;
  }): Promise<{ debtorId: string; renewedAt: Date; previousRevoked: boolean }> {
    const now = this.deps.clock.now();
    const staff = requireStaff(LINK_RENEWERS, BACKOFFICE_MFA_SECONDS, now.getTime());
    const record = requireCaseInScope(await this.deps.cases.find(requireCaseId(input.caseId)), staff);
    if (!UUID.test(input.debtorId ?? '')) throw CaseErrors.caseNotFound();
    const debtorId = input.debtorId.toLowerCase();
    if (!record.debtors.some((debtor) => debtor.id === debtorId)) throw CaseErrors.caseNotFound();
    requireOpen(record);
    const reason = optionalText('reason', input.reason, 500);
    const link = await new DebtorLinks(this.deps).renew(
      { caseId: record.id, debtorId },
      { agentId: staff.userId, reason },
    );
    await this.deps.audit.record({
      actorId: staff.userId,
      action: 'debtor_link.renewed',
      entityType: 'recovery_case',
      entityId: record.id,
      details: { debtorId, accessId: link.accessId, previousRevoked: link.renewed },
    });
    return { debtorId, renewedAt: now, previousRevoked: link.renewed };
  }
}
