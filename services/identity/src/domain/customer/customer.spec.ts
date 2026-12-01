import { displayName, parseOrganizationQuery, parsePersonQuery } from './customer';

describe('recherche de clients', () => {
  it('personne : numéro complet ou mots du nom, jamais la liste du personnel', () => {
    expect(parsePersonQuery('+229 01 97 00 00 45')).toEqual({ kind: 'phone', e164: '+2290197000045' });
    expect(parsePersonQuery('  Awa   Dossou ')).toEqual({ kind: 'name', words: ['Awa', 'Dossou'] });
    // Vide : la liste du personnel chez AccountAdminService, refusée ici.
    expect(parsePersonQuery('')).toBeNull();
    expect(parsePersonQuery('a')).toBeNull();
    expect(parsePersonQuery('x'.repeat(101))).toBeNull();
  });

  it('organisation : IFU (espaces ignorés) ou raison sociale', () => {
    expect(parseOrganizationQuery('3201 9123 45678')).toEqual({ kind: 'ifu', digits: '3201912345678' });
    expect(parseOrganizationQuery('32019')).toEqual({ kind: 'ifu', digits: '32019' });
    expect(parseOrganizationQuery(' Bénin   Propre ')).toEqual({ kind: 'name', text: 'Bénin Propre' });
    // Jokers de LIKE retirés.
    expect(parseOrganizationQuery('100%_net')).toEqual({ kind: 'name', text: '100net' });
  });

  it('organisation : recherche trop courte, trop longue ou plus longue qu’un IFU refusée', () => {
    expect(parseOrganizationQuery(' ')).toBeNull();
    expect(parseOrganizationQuery('3')).toBeNull();
    expect(parseOrganizationQuery('B')).toBeNull();
    expect(parseOrganizationQuery('%_')).toBeNull();
    expect(parseOrganizationQuery('32019123456789')).toBeNull();
    expect(parseOrganizationQuery('x'.repeat(101))).toBeNull();
  });

  it('nom affiché : prénom et nom, null tant que le profil est vide', () => {
    expect(displayName('Awa', 'Dossou')).toBe('Awa Dossou');
    expect(displayName(null, ' Dossou ')).toBe('Dossou');
    expect(displayName(null, null)).toBeNull();
    expect(displayName(' ', '')).toBeNull();
  });
});
