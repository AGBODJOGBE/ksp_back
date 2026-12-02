import {
  closedAccessEnd,
  closedCaseLink,
  DEFAULT_CLOSED_ACCESS_DAYS,
  type DebtorLink,
  isLinkActive,
  isOpenToDebtor,
  openCaseLink,
} from '../../domain/debtor-access';
import { type EvidenceActor } from '../cases/ports';
import { DebtorAccessErrors } from './debtor-access.errors';
import { type StoredDebtorAccess } from './debtor-access.ports';
import { type DebtorAccessDeps } from './debtor-access.use-cases';
import { contactsFingerprint, debtorTokenContext } from './debtor-contact';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lien rendu à l'émetteur : à mettre dans le message au débiteur, jamais dans un journal. */
export interface IssuedDebtorLink {
  accessId: string;
  /** Jeton en clair (43 caractères) : en base, son empreinte SHA-256 et sa forme chiffrée seulement. */
  token: string;
  /** Adresse du portail : `<RECOVERY_DEBTOR_BASE_URL>/<jeton>`. */
  url: string;
  /** Fin de validité : null tant que le dossier est ouvert (le lien vaut jusqu'à la clôture). */
  expiresAt: Date | null;
  /** Un lien précédent du débiteur a été révoqué (remplacement). */
  renewed: boolean;
  /** Lien actif repris tel quel : le même que dans les messages précédents. */
  reused: boolean;
}

/** Pourquoi un lien neuf remplace le précédent (journal de preuve). */
type Replacement = 'contacts_changed' | 'legacy' | 'agent_request' | 'other';

const REPLACEMENT_REASONS: Record<Replacement, string> = {
  contacts_changed: 'un téléphone ou un e-mail du débiteur a changé',
  legacy: 'lien émis avant l’amendement d’ADR-061, sans jeton conservé',
  agent_request: 'à la demande du chargé',
  other: 'remplacement',
};

/**
 * Liens personnels des débiteurs (ADR-061 amendé le 2026-12-01), au service des cas d'usage qui
 * écrivent au débiteur (premier message, relances, message du chargé, échéancier) ou qui ferment son
 * accès (dossier clos ou refusé, débiteur retiré). Un seul lien par débiteur et par dossier, le même
 * dans tous les messages, valable tant que le dossier est ouvert : son jeton est gardé chiffré (ADR-063)
 * à côté de l'empreinte qui sert à la recherche. Il est remplacé (l'ancien révoqué avec ses sessions)
 * quand un téléphone ou un e-mail du débiteur change, et à la demande du chargé. Pas de route : aucun
 * contrôle d'appelant ici, chaque appelant fait les siens. À construire avec les dépendances des cas
 * d'usage : `new DebtorLinks(deps)`.
 */
export class DebtorLinks {
  constructor(
    private readonly deps: Pick<DebtorAccessDeps, 'debtorAccess' | 'personalData' | 'clock' | 'ids'>,
  ) {}

  /**
   * Lien du débiteur dans ce dossier, actif ou suspendu : le lien actif s'il porte son jeton chiffré
   * et que les coordonnées du débiteur n'ont pas changé depuis son émission, sinon un lien neuf (le
   * précédent est révoqué avec ses sessions, dans la même transaction, sous le verrou du débiteur).
   */
  async issue(input: { caseId: string; debtorId: string }): Promise<IssuedDebtorLink> {
    await this.requireOpenCase(input);
    const now = this.deps.clock.now();
    const fingerprint = await this.fingerprintOf(input.debtorId);
    const outcome = await this.store(
      input,
      openCaseLink(now),
      fingerprint,
      (active) =>
        active.tokenEnc !== null &&
        active.link.expiresAt === null &&
        active.contactsFingerprint === fingerprint &&
        isLinkActive(active.link, now),
    );
    if (outcome.reused) return outcome;
    await this.journal(input.caseId, outcome.accessId, now, null, {
      action: 'debtor_link_issued',
      summary: outcome.renewed
        ? `Lien personnel du débiteur remplacé (${REPLACEMENT_REASONS[outcome.replacement]}), valable ` +
          'jusqu’à la clôture du dossier ; le précédent est révoqué avec ses sessions.'
        : 'Lien personnel du débiteur émis, valable jusqu’à la clôture du dossier.',
    });
    return outcome;
  }

  /**
   * Remplacement à la demande du chargé (RenewDebtorLink) : le lien actif est révoqué avec ses
   * sessions et un lien neuf le remplace, envoyé avec le prochain message. Dossier actif ou suspendu.
   */
  async renew(
    input: { caseId: string; debtorId: string },
    by: { agentId: string; reason: string | null },
  ): Promise<IssuedDebtorLink> {
    await this.requireOpenCase(input);
    const now = this.deps.clock.now();
    const outcome = await this.store(input, openCaseLink(now), await this.fingerprintOf(input.debtorId));
    const reason = by.reason ? ` : ${by.reason}` : '';
    await this.journal(input.caseId, outcome.accessId, now, by.agentId, {
      action: 'debtor_link_issued',
      summary: outcome.renewed
        ? `Lien personnel du débiteur remplacé à la demande du chargé${reason} ; le précédent est révoqué ` +
          'avec ses sessions.'
        : `Lien personnel du débiteur émis à la demande du chargé${reason}.`,
    });
    return outcome;
  }

  /**
   * Coordonnées du débiteur changées depuis l'émission du lien présenté (ouverture, code, session) :
   * le lien est révoqué avec ses sessions et la réponse est celle d'un lien inconnu ; le suivant part
   * avec le prochain message. Sans effet pour un lien antérieur à l'amendement (sans empreinte).
   */
  async revokeIfContactsChanged(access: {
    id: string;
    caseId: string;
    debtorId: string;
    contactsFingerprint: string | null;
  }): Promise<boolean> {
    if (access.contactsFingerprint === null) return false;
    if ((await this.fingerprintOf(access.debtorId)) === access.contactsFingerprint) return false;
    const now = this.deps.clock.now();
    const revoked = await this.deps.debtorAccess.store.revoke(
      { caseId: access.caseId, debtorId: access.debtorId },
      now,
    );
    if (revoked > 0) {
      await this.journal(access.caseId, access.id, now, null, {
        action: 'debtor_link_revoked',
        summary:
          'Lien personnel du débiteur révoqué avec ses sessions : un téléphone ou un e-mail du débiteur a ' +
          'changé ; un nouveau lien partira avec le prochain message.',
      });
    }
    return true;
  }

  /** Jours de lecture seule après la clôture (réglage du service, 30 par défaut). */
  private get closedAccessDays(): number {
    return this.deps.debtorAccess.closedAccessDays ?? DEFAULT_CLOSED_ACCESS_DAYS;
  }

  /**
   * Accès du débiteur à la clôture du dossier : ses liens encore valables le restent, en lecture seule
   * (attestation de solde et reçus), jusqu'à la clôture + N jours (réglable, 30) ; sans cette durée, ou
   * une fois écoulée, ils sont révoqués avec leurs sessions. Rend la fin de l'accès, ou null.
   */
  async closeAccess(input: { caseId: string; closedAt: Date }): Promise<{ until: Date | null }> {
    const now = this.deps.clock.now();
    const until = closedAccessEnd(input.closedAt, this.closedAccessDays);
    if (until === null || now >= until) {
      await this.revoke({ caseId: input.caseId });
      return { until: null };
    }
    await this.deps.debtorAccess.store.restrict({ caseId: input.caseId }, until, now);
    return { until };
  }

  /**
   * Lien en lecture seule d'un débiteur d'un dossier clos, valable jusqu'à la fin de l'accès après la
   * clôture : remis avec l'attestation de solde. Le lien du dossier, gardé en lecture seule par
   * `closeAccess`, est repris tel quel ; sans lui (lien antérieur, révoqué), un lien neuf de la même
   * durée. Null si cet accès est fermé (0 jour, délai écoulé).
   */
  async issueReadOnly(input: {
    caseId: string;
    debtorId: string;
    closedAt: Date;
  }): Promise<IssuedDebtorLink | null> {
    const now = this.deps.clock.now();
    const until = closedAccessEnd(input.closedAt, this.closedAccessDays);
    if (until === null || now >= until) return null;
    if (!UUID.test(input.caseId) || !UUID.test(input.debtorId)) throw DebtorAccessErrors.caseNotFound();
    const caseDebtor = await this.deps.debtorAccess.reader.caseDebtor(input.caseId, input.debtorId);
    if (!caseDebtor) throw DebtorAccessErrors.caseNotFound();
    if (caseDebtor.caseStatus !== 'closed') throw DebtorAccessErrors.caseNotOpen(caseDebtor.caseStatus);
    const outcome = await this.store(
      input,
      closedCaseLink(now, until),
      await this.fingerprintOf(input.debtorId),
      (active) =>
        active.tokenEnc !== null &&
        active.link.expiresAt !== null &&
        active.link.expiresAt.getTime() === until.getTime() &&
        isLinkActive(active.link, now),
    );
    if (!outcome.reused) {
      await this.journal(input.caseId, outcome.accessId, now, null, {
        action: 'debtor_link_issued',
        summary: outcome.renewed
          ? 'Lien personnel du débiteur remplacé, en lecture seule après la clôture ; le précédent est révoqué.'
          : 'Lien personnel du débiteur émis, en lecture seule après la clôture.',
      });
    }
    return outcome;
  }

  /**
   * Révoque les liens actifs d'un dossier (clos, refusé) ou d'un seul de ses débiteurs, et leurs
   * sessions : un jeton révoqué répond comme un jeton inconnu. Sans effet sur un lien déjà révoqué.
   */
  async revoke(input: { caseId: string; debtorId?: string }): Promise<{ revoked: number }> {
    return { revoked: await this.deps.debtorAccess.store.revoke(input, this.deps.clock.now()) };
  }

  /** Dossier du débiteur, actif ou suspendu (seul état où un lien s'émet). */
  private async requireOpenCase(input: { caseId: string; debtorId: string }): Promise<void> {
    if (!UUID.test(input.caseId) || !UUID.test(input.debtorId)) throw DebtorAccessErrors.caseNotFound();
    const caseDebtor = await this.deps.debtorAccess.reader.caseDebtor(input.caseId, input.debtorId);
    if (!caseDebtor) throw DebtorAccessErrors.caseNotFound();
    if (!isOpenToDebtor(caseDebtor.caseStatus)) throw DebtorAccessErrors.caseNotOpen(caseDebtor.caseStatus);
  }

  /** Empreinte des téléphones et e-mails valables du débiteur (index aveugles, ADR-063). */
  private async fingerprintOf(debtorId: string): Promise<string> {
    const { reader, secrets } = this.deps.debtorAccess;
    return contactsFingerprint(await reader.contacts(debtorId), this.deps.personalData, secrets);
  }

  /**
   * Lien gardé (`keep` le retient : même jeton, déchiffré) ou neuf (jeton tiré, chiffré lié à sa ligne,
   * le précédent révoqué avec ses sessions dans la même transaction).
   */
  private async store(
    input: { caseId: string; debtorId: string },
    link: DebtorLink,
    fingerprint: string,
    keep?: (active: StoredDebtorAccess) => boolean,
  ): Promise<IssuedDebtorLink & { replacement: Replacement }> {
    const { store, secrets } = this.deps.debtorAccess;
    const token = secrets.newToken();
    const accessId = this.deps.ids.next();
    let replaced: StoredDebtorAccess | null = null;
    const issued = await store.issue(
      {
        id: accessId,
        caseId: input.caseId,
        debtorId: input.debtorId,
        tokenHash: secrets.hashToken(token),
        tokenEnc: this.deps.personalData.encrypt(token, debtorTokenContext(accessId)),
        contactsFingerprint: fingerprint,
        link,
      },
      keep
        ? (active) => {
            if (keep(active)) return true;
            replaced = active;
            return false;
          }
        : undefined,
    );
    if (!issued) throw DebtorAccessErrors.caseNotFound();
    if (issued.kept) {
      const kept = issued.kept;
      const keptToken = this.deps.personalData.decrypt(kept.tokenEnc!, debtorTokenContext(kept.id));
      return {
        accessId: kept.id,
        token: keptToken,
        url: this.urlOf(keptToken),
        expiresAt: kept.link.expiresAt,
        renewed: false,
        reused: true,
        replacement: 'other',
      };
    }
    const previous = replaced as StoredDebtorAccess | null;
    const replacement: Replacement = !keep
      ? 'agent_request'
      : previous === null
        ? 'other'
        : previous.tokenEnc === null
          ? 'legacy'
          : previous.contactsFingerprint !== fingerprint
            ? 'contacts_changed'
            : 'other';
    return {
      accessId,
      token,
      url: this.urlOf(token),
      expiresAt: link.expiresAt,
      renewed: issued.replaced > 0,
      reused: false,
      replacement,
    };
  }

  private urlOf(token: string): string {
    return `${this.deps.debtorAccess.baseUrl.replace(/\/+$/, '')}/${token}`;
  }

  private journal(
    caseId: string,
    accessId: string,
    at: Date,
    agentId: string | null,
    entry: { action: 'debtor_link_issued' | 'debtor_link_revoked'; summary: string },
  ): Promise<void> {
    const actor: EvidenceActor = agentId ? { type: 'agent', id: agentId } : { type: 'system', id: null };
    return this.deps.debtorAccess.journal.record({
      caseId,
      accessId,
      occurredAt: at,
      actorType: actor.type as 'agent' | 'system',
      actorId: actor.id,
      action: entry.action,
      channel: null,
      summary: entry.summary,
    });
  }
}
