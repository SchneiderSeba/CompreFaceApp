export function isOperationalTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone || zone.length > 120) return false;
  try { new Intl.DateTimeFormat('es', { timeZone: zone }); return true; }
  catch { return false; }
}

export const zoneLabel = (zone: string | null) => zone
  ? 'Zona horaria de sede: ' + zone
  : 'UTC provisional · zona horaria de sede sin confirmar';

export function formatDateTime(value: string | null, zone: string | null, missing = 'Sin registros', includeSeconds = false) {
  if (!value) return missing;
  const instant = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value.replace(' ','T')+'Z');
  if (!Number.isFinite(instant.getTime())) return 'Fecha inválida';
  // The numeric offset distinguishes the two occurrences of a repeated local
  // time after the autumn clock change. Never derive the zone from the device.
  return new Intl.DateTimeFormat('es', {
    timeZone: zone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', ...(includeSeconds ? {second: '2-digit' as const} : {}), hourCycle: 'h23', timeZoneName: 'shortOffset'
  }).format(instant);
}
