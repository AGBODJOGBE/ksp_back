/**
 * Périodes de lecture de la finance (ADR-065) : début inclus, fin exclue. Le mois en cours se compte à
 * l'heure de Porto-Novo (UTC+1 toute l'année, sans heure d'été).
 */
export interface Period {
  from: Date;
  to: Date;
}

const BENIN_OFFSET_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Un export couvre 93 jours au plus (un trimestre). */
export const EXPORT_MAX_DAYS = 93;

/** Date et heure ISO 8601 avec fuseau (`2026-11-01T00:00:00+01:00`, `2026-10-31T23:00:00.000Z`). */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Instant d'une date ISO 8601 avec fuseau ; null si elle est mal formée. */
export function parseInstant(value: string): Date | null {
  if (!ISO_INSTANT.test(value)) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time);
}

/** Premier jour du mois en cours à 00:00, heure de Porto-Novo. */
export function startOfBeninMonth(now: Date): Date {
  const local = new Date(now.getTime() + BENIN_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - BENIN_OFFSET_MS);
}

/** Période par défaut : du premier jour du mois en cours à maintenant. */
export function currentMonth(now: Date): Period {
  return { from: startOfBeninMonth(now), to: now };
}

/** Période plus longue que la limite d'un export. */
export function exceedsExportLimit(period: Period): boolean {
  return period.to.getTime() - period.from.getTime() > EXPORT_MAX_DAYS * DAY_MS;
}
