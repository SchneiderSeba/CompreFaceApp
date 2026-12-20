import { Temporal } from '@js-temporal/polyfill';
import { AppError } from './http-errors.js';
import { parsePositiveId } from './validators.js';

const periods = { day: 1, week: 7, month: 30 };
export const MAX_REPORT_DAYS = 366;
const invalid = (message) => new AppError('INVALID_REPORT_FILTERS', message, 400);

export function reportConfiguration(env = process.env) {
  const timeZone = env.REPORT_TIME_ZONE?.trim() || 'UTC';
  const workdayStart = env.WORKDAY_START?.trim() || '09:00';
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(workdayStart)) throw new Error('WORKDAY_START debe ser HH:mm');
  // Allow named zones only, not a fixed offset that would ignore seasonal changes.
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(timeZone)) throw new Error('REPORT_TIME_ZONE debe ser una zona IANA');
  try { new Intl.DateTimeFormat('en', { timeZone }); }
  catch { throw new Error('REPORT_TIME_ZONE debe ser una zona IANA'); }
  return { timeZone, workdayStart };
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
    throw invalid('Ingresá fechas válidas con formato AAAA-MM-DD.');
  }
  try { return Temporal.PlainDate.from(value); }
  catch { throw invalid('Ingresá fechas válidas con formato AAAA-MM-DD.'); }
}

export function prepareReport(input = {}, {
  now = new Date(), ...config
} = reportConfiguration()) {
  const { timeZone, workdayStart } = config.timeZone ? config : reportConfiguration();
  const rawAsOf = input.asOf;
  if (rawAsOf != null && (typeof rawAsOf !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(rawAsOf))) {
    throw invalid('La hora de corte del reporte no es válida.');
  }
  let cut;
  try { cut = Temporal.Instant.from(rawAsOf ?? now.toISOString()); }
  catch { throw invalid('La hora de corte del reporte no es válida.'); }
  if (cut.epochMilliseconds > now.getTime()) throw invalid('La hora de corte no puede estar en el futuro.');
  const today = cut.toZonedDateTimeISO(timeZone).toPlainDate();
  const explicit = input.from != null || input.to != null;
  const type = explicit ? 'range' : (input.period ?? 'week');
  if (type !== 'range' && !Object.hasOwn(periods, type)) throw invalid('Elegí un período válido.');
  if (input.period != null && input.period !== 'range' && !Object.hasOwn(periods, input.period)) throw invalid('Elegí un período válido.');
  const from = type === 'range' ? date(input.from) : today.subtract({ days: periods[type] - 1 });
  const to = type === 'range' ? date(input.to) : today;
  const days = from.until(to, { largestUnit: 'days' }).days + 1;
  if (days < 1 || days > MAX_REPORT_DAYS) throw invalid(`Desde debe ser anterior o igual a Hasta (máximo ${MAX_REPORT_DAYS} días).`);
  const start = from.toZonedDateTime(timeZone).toInstant();
  const next = to.add({ days: 1 }).toZonedDateTime(timeZone).toInstant();
  const end = Temporal.Instant.compare(next,cut) <= 0 ? next : cut;
  const positive = (value, fallback, max) => {
    if (value == null) return fallback;
    if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) > max) {
      throw invalid('La paginación no es válida.');
    }
    return Number(value);
  };
  return {
    today:today.toString(), employeeId: input.employeeId == null ? null : parsePositiveId(input.employeeId,'El empleado'),
    page: positive(input.page,1,1_000_000), pageSize: positive(input.pageSize,20,100),
    from: from.toString(), to: to.toString(), days, type, timeZone, workdayStart,
    start: start.toString({ fractionalSecondDigits: 3 }), end: end.toString({ fractionalSecondDigits: 3 }),
    asOf: cut.toString({ fractionalSecondDigits: 3 })
  };
}

export function fillReportDays(filters, rows) {
  const counts = new Map(rows.map(row => [row.day, Number(row.count)]));
  let day = Temporal.PlainDate.from(filters.from);
  return Array.from({ length: filters.days }, () => {
    const key = day.toString();
    day = day.add({ days: 1 });
    return { day: key, count: counts.get(key) ?? 0 };
  });
}
