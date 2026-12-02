import { z } from 'zod';
import { formatAmount, formatCalendarDate, formatPercent } from '../format';
import { amount, calendarDate, type DocumentTemplate, line, phone, place, reference, text } from './template';

/**
 * Mandat de recouvrement groupé, version 1 (ADR-060, dépôt groupé du 2026-12-01) : le créancier
 * (mandant) confie en une fois à KSP (mandataire) le recouvrement de plusieurs créances, une par
 * débiteur et par dette (50 au plus), chacune formant un dossier distinct avec sa propre
 * rémunération ; signé en ligne par le créancier avec un seul code (ADR-044). Les frais de dossier
 * sont les frais d'étude de chaque dossier, non remboursables.
 * Texte sobre et générique, à faire valider par un juriste avant la production (ADR-044).
 */
const successFeePercent = z
  .number()
  .min(0)
  .max(50)
  .refine((value) => Math.abs(value * 10 - Math.round(value * 10)) < 1e-9, 'Une décimale au plus.');

const filingCase = z.strictObject({
  caseReference: reference,
  debtor: z.strictObject({
    name: line(200),
    address: line(300).optional(),
    phoneE164: phone.optional(),
  }),
  claim: z.strictObject({
    principal: amount,
    cause: text(1000),
    dueDate: calendarDate.optional(),
    /** Nombre de pièces justificatives transmises. */
    evidenceCount: z.int().min(0).max(500).optional(),
  }),
  fees: z.strictObject({
    /** Honoraires de résultat, en pourcentage des sommes recouvrées (0 à 50, une décimale). */
    successFeePercent,
    /** Frais d'étude du dossier, en FCFA, non remboursables. */
    fixedFee: z.int().min(0).max(100_000_000).optional(),
  }),
});

const schema = z
  .strictObject({
    /** Numéro du dépôt groupé (DG-000012). */
    filingReference: reference,
    creditor: z.strictObject({
      name: line(200),
      kind: z.enum(['individual', 'company']),
      /** IFU, RCCM ou numéro de pièce d'identité. */
      identification: line(100).optional(),
      address: line(300),
      phoneE164: phone.optional(),
      email: z.email().max(254).optional(),
      /** Personne morale : représentant et sa qualité. */
      representative: line(200).optional(),
    }),
    cases: z.array(filingCase).min(1).max(50),
    durationMonths: z.int().min(1).max(36),
    place,
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.cases.forEach((item, index) => {
      if (seen.has(item.caseReference)) {
        ctx.addIssue({
          code: 'custom',
          path: ['cases', index, 'caseReference'],
          message: 'Chaque dossier ne figure qu’une fois.',
        });
      }
      seen.add(item.caseReference);
    });
  });

export type RecoveryGroupMandateV1 = z.infer<typeof schema>;

export const recoveryGroupMandateV1: DocumentTemplate<RecoveryGroupMandateV1> = {
  code: 'recovery_group_mandate',
  version: 1,
  numberPrefix: 'MAG',
  signature: 'required',
  services: ['recovery'],
  schema,
  title: () => 'Mandat de recouvrement groupé',
  place: (v) => v.place,
  build: (v, { issuer }) => {
    const creditor: [string, string][] = [
      ['Nom', v.creditor.name],
      ['Qualité', v.creditor.kind === 'company' ? 'Personne morale' : 'Personne physique'],
    ];
    if (v.creditor.representative) creditor.push(['Représenté par', v.creditor.representative]);
    if (v.creditor.identification) creditor.push(['Identification', v.creditor.identification]);
    creditor.push(['Adresse', v.creditor.address]);
    if (v.creditor.phoneE164) creditor.push(['Téléphone', v.creditor.phoneE164]);
    if (v.creditor.email) creditor.push(['E-mail', v.creditor.email]);

    const totalPrincipal = v.cases.reduce((sum, item) => sum + item.claim.principal, 0);
    const totalFees = v.cases.reduce((sum, item) => sum + (item.fees.fixedFee ?? 0), 0);
    const details = v.cases.map((item) => {
      const parts = [`${item.caseReference} — ${item.debtor.name}`];
      if (item.debtor.address) parts.push(item.debtor.address);
      if (item.debtor.phoneE164) parts.push(item.debtor.phoneE164);
      parts.push(item.claim.cause);
      if (item.claim.dueDate) parts.push(`échéance ${formatCalendarDate(item.claim.dueDate)}`);
      if (item.claim.evidenceCount !== undefined) {
        parts.push(`${item.claim.evidenceCount} pièce(s) justificative(s) transmise(s)`);
      }
      return `${parts.join(' ; ')}.`;
    });

    const fees = [
      'Honoraires de résultat : le pourcentage indiqué pour chaque dossier, appliqué aux sommes ' +
        'effectivement recouvrées sur ce dossier, dû au fur et à mesure des encaissements.',
    ];
    if (totalFees > 0) {
      fees.push(
        `Frais d’étude des dossiers : ${formatAmount(totalFees)} au total (montant de chaque dossier ` +
          'indiqué ci-dessus), payés en une fois à l’envoi du dépôt et non remboursables : ils restent ' +
          'acquis au mandataire pour chaque dossier, qu’il soit retenu, refusé après examen, classé faute ' +
          'de complément ou reconnu irrecouvrable.',
      );
    }
    fees.push('Aucune autre somme ne peut être réclamée au mandant sans son accord écrit préalable.');

    return [
      { kind: 'heading', text: 'Le mandant (créancier)' },
      { kind: 'fields', rows: creditor },
      { kind: 'heading', text: 'Le mandataire' },
      {
        kind: 'fields',
        rows: [
          ['Nom', issuer.name],
          ['Adresse', issuer.address],
        ],
      },
      { kind: 'heading', text: 'Objet du mandat' },
      {
        kind: 'paragraph',
        text:
          `Le mandant confie au mandataire, qui l’accepte, le recouvrement amiable des ${v.cases.length} ` +
          `créance(s) du dépôt ${v.filingReference} décrites ci-dessous, qu’il détient sur les débiteurs ` +
          'désignés. Chaque créance forme un dossier distinct, suivi et clos séparément, avec sa propre ' +
          'rémunération. Le mandataire agit au nom et pour le compte du mandant.',
      },
      { kind: 'heading', text: 'Les dossiers confiés' },
      {
        kind: 'table',
        columns: ['Dossier', 'Débiteur', 'Montant principal', 'Honoraires', 'Frais d’étude'],
        align: ['left', 'left', 'right', 'right', 'right'],
        rows: v.cases.map((item) => [
          item.caseReference,
          item.debtor.name,
          formatAmount(item.claim.principal),
          formatPercent(item.fees.successFeePercent),
          item.fees.fixedFee ? formatAmount(item.fees.fixedFee) : '—',
        ]),
        totalRow: ['Total', '', formatAmount(totalPrincipal), '', formatAmount(totalFees)],
      },
      { kind: 'heading', text: 'Détail des créances' },
      { kind: 'list', items: details },
      { kind: 'heading', text: 'Missions du mandataire' },
      {
        kind: 'list',
        items: [
          'relancer chaque débiteur par téléphone, message, courrier ou visite ;',
          'lui adresser une mise en demeure au nom du mandant ;',
          'négocier un échéancier de paiement, soumis à l’accord du mandant ;',
          'tenir le mandant informé de l’avancement de chaque dossier dans son espace KSP.',
        ],
      },
      { kind: 'heading', text: 'Rémunération' },
      { kind: 'list', items: fees },
      { kind: 'heading', text: 'Durée et fin du mandat' },
      {
        kind: 'paragraph',
        text:
          `Le présent mandat est conclu pour une durée de ${v.durationMonths} mois à compter de sa ` +
          'signature. Chaque partie peut y mettre fin à tout moment par écrit, pour tout ou partie des ' +
          'dossiers ; les honoraires restent dus sur les sommes recouvrées avant la fin du mandat.',
      },
      { kind: 'heading', text: 'Engagements du mandant' },
      {
        kind: 'paragraph',
        text:
          'Le mandant certifie que chaque créance est réelle et exigible, et que les informations et ' +
          'pièces transmises sont exactes. Il informe sans délai le mandataire de tout paiement ou ' +
          'accord intervenu directement avec un débiteur.',
      },
      { kind: 'heading', text: 'Signature électronique' },
      {
        kind: 'paragraph',
        text:
          'Le mandant signe le présent mandat électroniquement, en une seule fois pour l’ensemble des ' +
          'dossiers, au moyen d’un code à usage unique reçu sur son téléphone ou par e-mail. Le ' +
          'certificat de signature ajouté en dernière page fait partie du document.',
      },
      {
        kind: 'signatures',
        parties: [
          { role: 'Le mandant', name: v.creditor.name, note: 'Signature électronique, voir le certificat' },
          { role: 'Le mandataire', name: issuer.name, note: 'Mandat accepté' },
        ],
      },
    ];
  },
};
