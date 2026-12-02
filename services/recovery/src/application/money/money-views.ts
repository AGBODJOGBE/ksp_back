import { localDay, type LocalDay } from '../../domain/calendar';
import { partnerTransferDeadline } from '../../domain/deadlines';
import { FIXED_RULES } from '../../domain/settings';
import { loadSettings } from '../settings.use-cases';
import { caseView, type CaseView, displayNames } from '../cases/case-views';
import { type RecoveryCaseRecord } from '../cases/ports';
import {
  type ClosureRecord,
  type CollectionRecord,
  type DisputeRecord,
  type OfflinePaymentRecord,
} from './money.ports';
import { type MoneyDeps, overpaidBalance } from './money-rules';

/**
 * Vues de l'argent : la fiche du dossier (R2) complétée de ses encaissements, contestations, clôture
 * et trop-perçu à rembourser ; les paiements hors ligne avec les noms affichés de leurs auteurs.
 */
export interface MoneyCaseView {
  view: CaseView;
  collections: CollectionRecord[];
  disputes: DisputeRecord[];
  closure: ClosureRecord | null;
  closedByName: string;
}

export async function moneyCaseView(
  deps: MoneyDeps,
  record: RecoveryCaseRecord,
  now: Date,
): Promise<MoneyCaseView> {
  const { settings } = await loadSettings(deps.settings);
  return withMoney(deps, await caseView(deps, record, settings, now));
}

/**
 * Fiche d'un dossier déjà lue et autorisée (GetCase, GetMyCase) complétée de son argent :
 * encaissements, contestations, clôture, trop-perçu à rembourser, et montant abandonné par une
 * remise exécutée (`amounts.waived`), retiré du reste dû : même règle que la situation du débiteur.
 */
export async function withMoney(
  deps: Pick<MoneyDeps, 'money' | 'directory' | 'settlementTerms'>,
  view: CaseView,
): Promise<MoneyCaseView> {
  const caseId = view.record.id;
  const [money, collections, disputes, executed] = await Promise.all([
    deps.money.money(caseId),
    deps.money.collections(caseId),
    deps.money.disputes(caseId),
    deps.settlementTerms.executed({ caseId }),
  ]);
  const waived = executed?.waived ?? 0;
  const closedBy = money.closure?.closedBy;
  const names =
    closedBy && (closedBy.type === 'agent' || closedBy.type === 'creditor') && closedBy.id
      ? await displayNames(deps.directory, [], [closedBy.id])
      : null;
  return {
    view: {
      ...view,
      amounts: {
        ...view.amounts,
        waived,
        due: Math.max(0, view.amounts.due - waived),
        overpaid: overpaidBalance(money),
      },
    },
    collections,
    disputes,
    closure: money.closure,
    closedByName: names && closedBy?.id ? names.user(closedBy.id) : '',
  };
}

export interface OfflinePaymentView {
  payment: OfflinePaymentRecord;
  caseNumber: string;
  recordedByName: string;
  reviewedByName: string;
  /** Somme déclarée par un partenaire : date limite de son virement à KSP (R-HU-05) ; null sinon. */
  transferBy: LocalDay | null;
}

/**
 * Date limite du virement à KSP d'une somme déclarée par un partenaire : 5 jours ouvrés après la
 * déclaration (R-HU-05), jours fériés enregistrés exclus.
 */
export async function transferDeadlines(
  deps: Pick<MoneyDeps, 'holidays'>,
  declaredAt: readonly Date[],
): Promise<LocalDay[]> {
  if (declaredAt.length === 0) return [];
  const times = declaredAt.map((at) => at.getTime());
  // Fenêtre large : 5 jours ouvrés tiennent toujours dans les 60 jours qui suivent.
  const from = localDay(new Date(Math.min(...times)));
  const until = localDay(new Date(Math.max(...times) + 60 * 86_400_000));
  const holidays = new Set((await deps.holidays.between(from, until)).map((holiday) => holiday.date));
  return declaredAt.map((at) =>
    partnerTransferDeadline(at, FIXED_RULES.partnerTransferBusinessDays, holidays),
  );
}

export async function offlinePaymentViews(
  deps: Pick<MoneyDeps, 'directory' | 'holidays'>,
  items: readonly (OfflinePaymentRecord & { caseNumber: string })[],
): Promise<OfflinePaymentView[]> {
  if (items.length === 0) return [];
  const people = items.flatMap((item) => [item.recordedBy, ...(item.reviewedBy ? [item.reviewedBy] : [])]);
  const partners = items.filter((item) => item.source === 'partner');
  const [names, deadlines] = await Promise.all([
    displayNames(deps.directory, [], people),
    transferDeadlines(
      deps,
      partners.map((item) => item.createdAt),
    ),
  ]);
  const transferBy = new Map(partners.map((item, index) => [item.id, deadlines[index] ?? null]));
  return items.map(({ caseNumber, ...payment }) => ({
    payment,
    caseNumber,
    recordedByName: names.user(payment.recordedBy),
    reviewedByName: names.user(payment.reviewedBy),
    transferBy: transferBy.get(payment.id) ?? null,
  }));
}
