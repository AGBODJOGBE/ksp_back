import { currentMonth, exceedsExportLimit, parseInstant, startOfBeninMonth } from './finance-period';
import { CSV_COLUMNS, csvHeader, csvLine, csvText, type ExportedTransaction } from './transactions-csv';

describe('périodes de lecture de la finance (ADR-065)', () => {
  it('date ISO 8601 avec fuseau, sinon refusée', () => {
    expect(parseInstant('2026-11-01T00:00:00+01:00')?.toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect(parseInstant('2026-10-31T23:00:00.000Z')?.toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect(parseInstant('2026-11-01T08:30Z')?.toISOString()).toBe('2026-11-01T08:30:00.000Z');
    for (const value of [
      '',
      '2026-11-01',
      '2026-11-01T00:00:00',
      '01/11/2026',
      '2026-13-45T00:00:00Z',
      'x',
    ]) {
      expect(parseInstant(value)).toBeNull();
    }
  });

  it('mois en cours à l’heure de Porto-Novo (UTC+1)', () => {
    expect(startOfBeninMonth(new Date('2026-11-27T10:15:00.000Z')).toISOString()).toBe(
      '2026-10-31T23:00:00.000Z',
    );
    // 23 h 30 UTC le 30 novembre : déjà le 1er décembre à Porto-Novo.
    expect(startOfBeninMonth(new Date('2026-11-30T23:30:00.000Z')).toISOString()).toBe(
      '2026-11-30T23:00:00.000Z',
    );
    // Passage d'année.
    expect(startOfBeninMonth(new Date('2026-12-31T23:10:00.000Z')).toISOString()).toBe(
      '2026-12-31T23:00:00.000Z',
    );
    const now = new Date('2026-11-27T10:15:00.000Z');
    expect(currentMonth(now)).toEqual({ from: new Date('2026-10-31T23:00:00.000Z'), to: now });
  });

  it('export : 93 jours au plus', () => {
    const from = new Date('2026-08-01T00:00:00.000Z');
    expect(exceedsExportLimit({ from, to: new Date('2026-11-02T00:00:00.000Z') })).toBe(false);
    expect(exceedsExportLimit({ from, to: new Date('2026-11-02T00:00:00.001Z') })).toBe(true);
  });
});

describe('export CSV des transactions (ADR-065)', () => {
  const row: ExportedTransaction = {
    id: '0193a1f0-5b7c-7d3e-9f4a-6b7c8d9e0f21',
    kind: 'service_payment',
    caller: 'cleaning',
    reference: 'cleaning_session:0193a1ee-2c4d-7e5f-8a6b-7c8d9e0f1a2b',
    holder: { type: 'user', id: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f' },
    amount: 15000,
    grossAmount: null,
    commission: null,
    commissionRateBps: null,
    description: 'Nettoyage — séance 3/15',
    reversesTransactionId: null,
    payoutId: null,
    actorId: '0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f',
    object: { type: 'cleaning_session', id: '0193a1ee-2c4d-7e5f-8a6b-7c8d9e0f1a2b', part: null },
    createdAt: new Date('2026-11-27T09:12:44.512Z'),
    activity: 'cleaning',
    category: 'session',
    platformRevenue: 15000,
  };

  it('colonnes stables, séparateur point-virgule, fin de ligne CRLF', () => {
    expect(csvHeader()).toBe(
      'date;transaction;sorte;activite;poste;montant;brut;commission;produit_ksp;titulaire_type;titulaire;' +
        'objet_type;objet;objet_part;appelant;reference;libelle;annule;auteur\r\n',
    );
    expect(csvLine(row)).toBe(
      '2026-11-27T09:12:44.512Z;0193a1f0-5b7c-7d3e-9f4a-6b7c8d9e0f21;service_payment;cleaning;session;15000;;;' +
        '15000;user;0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f;cleaning_session;' +
        '0193a1ee-2c4d-7e5f-8a6b-7c8d9e0f1a2b;;cleaning;cleaning_session:0193a1ee-2c4d-7e5f-8a6b-7c8d9e0f1a2b;' +
        'Nettoyage — séance 3/15;;0192f1c4-7a2b-7c3d-8e4f-5a6b7c8d9e0f\r\n',
    );
    expect(csvLine(row).split(';')).toHaveLength(CSV_COLUMNS.length);
  });

  it('montants entiers en FCFA, signe gardé, encaissement avec brut et commission', () => {
    const line = csvLine({
      ...row,
      kind: 'collection',
      amount: 21875,
      grossAmount: 25000,
      commission: 3125,
      platformRevenue: 3125,
      object: null,
    });
    expect(line.split(';').slice(5, 9)).toEqual(['21875', '25000', '3125', '3125']);
    expect(csvLine({ ...row, platformRevenue: -5000 }).split(';')[8]).toBe('-5000');
  });

  it('texte : séparateur, guillemets et sauts de ligne protégés ; jamais lu comme une formule', () => {
    expect(csvText('Motif ; avec "guillemets"')).toBe('"Motif ; avec ""guillemets"""');
    expect(csvText('ligne 1\nligne 2')).toBe('"ligne 1\nligne 2"');
    expect(csvText('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    for (const start of ['+', '-', '@', '\t']) expect(csvText(`${start}cmd`)).toBe(`'${start}cmd`);
    expect(csvText(null)).toBe('');
    expect(csvText('Recharge Mobile Money')).toBe('Recharge Mobile Money');
  });
});
