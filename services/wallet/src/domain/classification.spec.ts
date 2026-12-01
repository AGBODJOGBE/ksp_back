import {
  ACTIVITIES,
  categoriesOf,
  CATEGORIES,
  classify,
  type ClassificationInput,
  isRevenueAccount,
  revenueCategory,
  REVENUE_ACCOUNTS,
  transactionCategoriesOf,
} from './classification';

const tx = (
  kind: string,
  caller: string,
  objectType: string | null = null,
  objectPart: string | null = null,
  holderType = 'user',
): ClassificationInput => ({ kind, caller, objectType, objectPart, holderType });

describe('activité et poste d’une transaction (ADR-065)', () => {
  const cases: [string, ClassificationInput, string][] = [
    // Nettoyage : KSP gagne les frais de visite et le prix des séances, jamais une commission.
    [
      'frais de visite',
      tx('service_payment', 'cleaning', 'cleaning_request', 'visit_fee'),
      'cleaning/visit_fee',
    ],
    [
      'séance payée par un particulier',
      tx('service_payment', 'cleaning', 'cleaning_session'),
      'cleaning/session',
    ],
    [
      'facture payée par une entreprise',
      tx('service_payment', 'billing', 'billing_invoice', null, 'organization'),
      'cleaning/organization_invoice',
    ],
    [
      'facture payée par un particulier',
      tx('service_payment', 'billing', 'billing_invoice'),
      'cleaning/customer_invoice',
    ],
    [
      'crédit d’une réclamation',
      tx('service_credit', 'cleaning', 'cleaning_claim', 'credit'),
      'cleaning/credit',
    ],
    [
      'geste commercial sur une séance',
      tx('service_credit', 'cleaning', 'cleaning_session'),
      'cleaning/credit',
    ],
    [
      'remboursement de frais de visite',
      tx('refund', 'cleaning', 'cleaning_request', 'visit_fee'),
      'cleaning/credit',
    ],
    ['remboursement d’une séance', tx('refund', 'cleaning', 'cleaning_session'), 'cleaning/credit'],
    [
      'avoir sur une facture (crédit de billing)',
      tx('service_credit', 'billing', 'billing_invoice', null, 'organization'),
      'cleaning/credit',
    ],
    ['remboursement d’une facture', tx('refund', 'billing', 'billing_invoice'), 'cleaning/credit'],
    // Recouvrement.
    [
      'encaissement pour un créancier',
      tx('collection', 'recovery', null, null, 'organization'),
      'recovery/collection',
    ],
    ['annulation d’un encaissement', tx('reversal', 'recovery'), 'recovery/collection'],
    [
      'commission facturée',
      tx('service_payment', 'billing', 'billing_commission_invoice', null, 'organization'),
      'recovery/commission_invoiced',
    ],
    ['frais de dossier', tx('service_payment', 'recovery', 'recovery_case_fee'), 'recovery/case_fee'],
    ['forfait d’étude', tx('service_payment', 'recovery', 'recovery_study_fee'), 'recovery/study_fee'],
    ['provision versée', tx('service_payment', 'recovery', 'recovery_provision'), 'recovery/provision'],
    ['provision rendue', tx('refund', 'recovery', 'recovery_provision'), 'recovery/provision'],
    ['remboursement de frais de dossier', tx('refund', 'recovery', 'recovery_case_fee'), 'recovery/credit'],
    [
      'remboursement d’une commission facturée',
      tx('refund', 'billing', 'billing_commission_invoice'),
      'recovery/credit',
    ],
    [
      'avoir sur une commission facturée',
      tx('service_credit', 'billing', 'billing_commission_invoice'),
      'recovery/credit',
    ],
    // Un crédit décidé par recovery sort des produits, même s'il cite une provision.
    ['crédit décidé par recovery', tx('service_credit', 'recovery', 'recovery_provision'), 'recovery/credit'],
    ['reversement retenu', tx('payout_hold', 'wallet', null, null, 'organization'), 'recovery/payout'],
    ['reversement effectué', tx('payout_settlement', 'wallet'), 'recovery/payout'],
    ['reversement rendu', tx('payout_release', 'wallet'), 'recovery/payout'],
    // Hors métier.
    ['recharge', tx('top_up', 'wallet'), 'wallet/top_up'],
    ['retrait retenu', tx('withdrawal_hold', 'wallet'), 'wallet/withdrawal'],
    ['retrait viré', tx('withdrawal_settlement', 'wallet'), 'wallet/withdrawal'],
    ['retrait rendu', tx('withdrawal_release', 'wallet'), 'wallet/withdrawal'],
    ['crédit saisi par la finance', tx('refund', 'wallet'), 'wallet/manual_credit'],
  ];

  it.each(cases)('%s', (_label, input, expected) => {
    const result = classify(input);
    expect(`${result.activity}/${result.category}`).toBe(expected);
    expect(result.known).toBe(true);
  });

  const unknown: [string, ClassificationInput][] = [
    ['sorte inconnue', tx('adjustment', 'wallet')],
    ['appelant inconnu', tx('service_payment', 'tourism', 'tourism_booking')],
    ['objet inconnu de cleaning', tx('service_payment', 'cleaning', 'cleaning_mission', 'deposit')],
    [
      'demande de cleaning sans part de frais de visite',
      tx('service_payment', 'cleaning', 'cleaning_request'),
    ],
    ['objet inconnu de billing', tx('service_payment', 'billing', 'billing_subscription')],
    ['objet inconnu de recovery', tx('service_payment', 'recovery', 'recovery_other')],
    ['paiement sans objet', tx('service_payment', 'cleaning')],
    ['encaissement d’un autre service', tx('collection', 'billing')],
    ['recharge écrite par un service', tx('top_up', 'cleaning')],
    ['crédit de billing sans objet connu', tx('service_credit', 'billing', 'billing_subscription')],
  ];

  it.each(unknown)('cas inconnu classé wallet/other, jamais refusé : %s', (_label, input) => {
    expect(classify(input)).toEqual({ activity: 'wallet', category: 'other', known: false });
  });

  it('listes fermées : chaque poste appartient à au moins une activité, et inversement', () => {
    expect(ACTIVITIES).toEqual(['cleaning', 'recovery', 'wallet']);
    const listed = new Set(ACTIVITIES.flatMap((activity) => categoriesOf(activity)));
    expect([...listed].sort()).toEqual([...CATEGORIES].sort());
    // Chaque cas de la règle rend un poste de son activité.
    for (const [, input] of cases) {
      const { activity, category } = classify(input);
      expect(transactionCategoriesOf(activity)).toContain(category);
    }
  });

  it('commission retenue : poste d’une ligne de produit, jamais celui d’une transaction', () => {
    expect(categoriesOf('recovery')).toContain('commission_deducted');
    expect(transactionCategoriesOf('recovery')).not.toContain('commission_deducted');
    expect(cases.map(([, input]) => classify(input).category)).not.toContain('commission_deducted');
  });

  it('poste d’une ligne de produit : la commission sur ksp:commission, sinon le poste de la transaction', () => {
    expect(REVENUE_ACCOUNTS).toEqual(['ksp:service_revenue', 'ksp:commission']);
    expect(revenueCategory('ksp:commission', 'collection')).toBe('commission_deducted');
    expect(revenueCategory('ksp:service_revenue', 'session')).toBe('session');
    expect(revenueCategory('ksp:service_revenue', 'credit')).toBe('credit');
    expect(isRevenueAccount('ksp:service_revenue')).toBe(true);
    expect(isRevenueAccount('ksp:commission')).toBe(true);
    // Argent de tiers : jamais un produit.
    for (const account of [
      'ksp:recovery_provisions',
      'ksp:collections',
      'ksp:prepaid_funds',
      'ksp:payouts_in_transit',
      'ksp:prepaid_withdrawals_in_transit',
      'prepaid:user:0192f1c4-0000-7000-8000-00000000c001',
    ]) {
      expect(isRevenueAccount(account)).toBe(false);
    }
  });
});
