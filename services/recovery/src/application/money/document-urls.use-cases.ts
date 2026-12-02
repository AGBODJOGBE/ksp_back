import { AppError } from '@ksp/platform';
import { requireCaseInScope, requireOwnCase } from '../cases/case-access';
import { UUID } from '../cases/case-input';
import { requireCaseId } from '../cases/creditor-cases.use-cases';
import { type CaseDocumentData, type RecoveryCaseRecord } from '../cases/ports';
import { BACKOFFICE_MFA_SECONDS, CASE_READERS, currentCreditor, requireStaff } from '../shared/access';
import { type MoneyDeps } from './money-rules';

/**
 * Lecture des pièces d'un dossier (justificatifs, mandat signé, pièces du débiteur, réponses à une
 * contestation, documents produits) par une adresse de courte durée : celle de document pour un
 * document produit (version signée s'il l'est), celle de file pour un fichier rattaché au dossier.
 * Chaque téléchargement est tracé à l'audit, sans le libellé de la pièce (saisi librement).
 */

export interface DocumentUrl {
  url: string;
  expiresAt: string;
}

/** Pièce inconnue, ou que l'appelant ne voit pas : jamais d'indice. */
export const documentNotFound = () =>
  AppError.notFound('RECOVERY_CASE_NOT_FOUND', 'Cette pièce est introuvable.');

/**
 * Pièce du dossier désignée par son identifiant (`CaseDocument.id`) ou par celui de son fichier ou
 * de son document, parmi celles que l'appelant voit ; sinon null.
 */
export function findCaseDocument(
  record: RecoveryCaseRecord,
  id: string,
  shown: (document: CaseDocumentData) => boolean = () => true,
): CaseDocumentData | null {
  const key = (id ?? '').toLowerCase();
  if (!UUID.test(key)) return null;
  return (
    record.documents.find(
      (document) =>
        shown(document) &&
        (document.fileId !== null || document.documentId !== null) &&
        (document.id === key || document.fileId === key || document.documentId === key),
    ) ?? null
  );
}

/** Adresse de lecture de la pièce, chez document ou chez file. */
export function caseDocumentUrl(
  deps: Pick<MoneyDeps, 'documentUrls' | 'debtorUploads'>,
  record: RecoveryCaseRecord,
  document: CaseDocumentData,
): Promise<DocumentUrl> {
  return document.documentId
    ? deps.documentUrls.readUrl(document.documentId)
    : deps.debtorUploads.readUrl({ fileId: document.fileId!, caseId: record.id });
}

/** Lit la pièce et trace le téléchargement à l'audit. */
export async function downloadCaseDocument(
  deps: Pick<MoneyDeps, 'documentUrls' | 'debtorUploads' | 'audit'>,
  input: { actorId: string; action: string; record: RecoveryCaseRecord; document: CaseDocumentData },
): Promise<DocumentUrl> {
  const url = await caseDocumentUrl(deps, input.record, input.document);
  await deps.audit.record({
    actorId: input.actorId,
    action: input.action,
    entityType: 'recovery_case',
    entityId: input.record.id,
    details: { caseDocumentId: input.document.id, kind: input.document.kind },
  });
  return url;
}

/**
 * Pièce d'un dossier du créancier connecté (GetMyCaseDocumentUrl) : toutes celles que sa fiche
 * montre ; un membre lecteur de l'organisation les lit aussi. Dossier d'un autre créancier ou pièce
 * inconnue : RECOVERY_CASE_NOT_FOUND.
 */
export class GetMyCaseDocumentUrlUseCase {
  constructor(private readonly deps: MoneyDeps) {}

  async execute(input: { caseId: string; caseDocumentId: string }): Promise<DocumentUrl> {
    const creditor = currentCreditor();
    const record = requireOwnCase(await this.deps.cases.find(requireCaseId(input.caseId)), creditor);
    const document = findCaseDocument(record, input.caseDocumentId);
    if (!document) throw documentNotFound();
    return downloadCaseDocument(this.deps, {
      actorId: creditor.userId,
      action: 'creditor.document_downloaded',
      record,
      document,
    });
  }
}

/**
 * Pièce d'un dossier lue au back-office (GetCaseDocumentUrl) : rôles qui lisent les dossiers, un
 * chargé seul ne voyant que les siens. Hors périmètre ou pièce inconnue : RECOVERY_CASE_NOT_FOUND.
 */
export class GetCaseDocumentUrlUseCase {
  constructor(private readonly deps: MoneyDeps) {}

  async execute(input: { caseId: string; caseDocumentId: string }): Promise<DocumentUrl> {
    const now = this.deps.clock.now();
    const staff = requireStaff(CASE_READERS, BACKOFFICE_MFA_SECONDS, now.getTime());
    const record = requireCaseInScope(await this.deps.cases.find(requireCaseId(input.caseId)), staff);
    const document = findCaseDocument(record, input.caseDocumentId);
    if (!document) throw documentNotFound();
    return downloadCaseDocument(this.deps, {
      actorId: staff.userId,
      action: 'case.document_downloaded',
      record,
      document,
    });
  }
}
