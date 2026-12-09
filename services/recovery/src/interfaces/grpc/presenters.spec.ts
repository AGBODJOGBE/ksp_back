import { type recoveryV1 } from '@ksp/contracts';
import { amountOf, pricingInputOf } from './presenters';

/**
 * Montants facultatifs reçus par gRPC. Les protos sont chargés avec `defaults: true` : un message
 * absent arrive à null (et non undefined), comme le rend la gateway pour un champ laissé vide.
 */
const asReceived = (input: Record<string, unknown>) => input as unknown as recoveryV1.PricingRuleInput;

const RULE = {
  object: 'recovery_commission',
  rateBps: -1,
  tiers: [],
  stageRates: [],
  target: null,
  validFrom: '',
  validUntil: '',
  label: 'Commission',
  previousVersionId: '',
};

describe('montants facultatifs absents (null du chargement des protos)', () => {
  it('amountOf rend null pour un montant absent, undefined comme null', () => {
    expect(amountOf('minimum', undefined)).toBeNull();
    expect(amountOf('minimum', null)).toBeNull();
    expect(amountOf('minimum', { amount: 5000, currency: 'XOF' })).toBe(5000);
  });

  it('règle en pourcentage sans montant fixe ni bornes', () => {
    const input = pricingInputOf(
      asReceived({
        ...RULE,
        mode: 'percentage',
        rateBps: 1500,
        fixedAmount: null,
        minimum: null,
        maximum: null,
      }),
    );
    expect(input).toMatchObject({
      mode: 'percentage',
      rateBps: 1500,
      fixedAmount: null,
      minimum: null,
      maximum: null,
    });
  });

  it('barème par tranches : dernière tranche sans plafond, tranche à taux sans montant', () => {
    const input = pricingInputOf(
      asReceived({
        ...RULE,
        mode: 'tiered',
        fixedAmount: null,
        minimum: null,
        maximum: null,
        tiers: [
          {
            upTo: { amount: 100000, currency: 'XOF' },
            rateBps: -1,
            fixedAmount: { amount: 5000, currency: 'XOF' },
          },
          { upTo: null, rateBps: 800, fixedAmount: null },
        ],
      }),
    );
    expect(input.tiers).toEqual([
      { upTo: 100000, rateBps: null, fixedAmount: 5000 },
      { upTo: null, rateBps: 800, fixedAmount: null },
    ]);
  });
});
