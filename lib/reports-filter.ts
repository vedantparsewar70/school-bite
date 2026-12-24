/** Client-safe date filter helpers for Admin → Reports (meal dates in IST). */
import { getTodayString } from './utils';

export type ReportPreset = 'all' | 'today' | 'yesterday' | 'week' | 'month' | 'single' | 'custom';

export interface ReportDateRange {
  from: string | null;
  to: string | null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True when `value` is a real calendar date in YYYY-MM-DD format. */
export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Shifts a YYYY-MM-DD date string by `days` using UTC calendar arithmetic (no DST drift). */
export function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Returns the YYYY-MM-DD range for a quick preset relative to `today` (IST). */
export function presetDateRange(
  preset: 'all' | 'today' | 'yesterday' | 'week' | 'month',
  today: string = getTodayString()
): ReportDateRange {
  if (preset === 'all') return { from: null, to: null };
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'yesterday') {
    const yest = addDaysIso(today, -1);
    return { from: yest, to: yest };
  }
  if (preset === 'week') {
    // Monday to Sunday containing `today`.
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const daysSinceMonday = dow === 0 ? 6 : dow - 1;
    const monday = addDaysIso(today, -daysSinceMonday);
    return { from: monday, to: addDaysIso(monday, 6) };
  }
  // 'month': 1st to last day of `today`'s month.
  const [y, m] = today.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(lastDay).padStart(2, '0')}` };
}

/** Detects which filter preset matches a given `{ from, to }` range relative to `today`. */
export function detectReportPreset(
  from: string | null,
  to: string | null,
  today: string = getTodayString()
): ReportPreset {
  if (!from && !to) return 'all';
  const matches = (p: 'today' | 'yesterday' | 'week' | 'month') => {
    const r = presetDateRange(p, today);
    return r.from === from && r.to === to;
  };
  if (matches('today')) return 'today';
  if (matches('yesterday')) return 'yesterday';
  if (matches('week')) return 'week';
  if (matches('month')) return 'month';
  if (from && to && from === to) return 'single';
  return 'custom';
}

/** Validates `?from=&to=` query params on the reports API. */
export function parseReportDateParams(searchParams: URLSearchParams):
  | { ok: true; from: string | null; to: string | null }
  | { ok: false; error: string } {
  const rawFrom = searchParams.get('from')?.trim() || '';
  const rawTo = searchParams.get('to')?.trim() || '';

  if (rawFrom && !isValidIsoDate(rawFrom)) {
    return { ok: false, error: 'Invalid "from" date. Use YYYY-MM-DD.' };
  }
  if (rawTo && !isValidIsoDate(rawTo)) {
    return { ok: false, error: 'Invalid "to" date. Use YYYY-MM-DD.' };
  }

  const from = rawFrom || null;
  const to = rawTo || null;
  if (from && to && from > to) {
    return { ok: false, error: '"From" date must be on or before "To" date.' };
  }
  return { ok: true, from, to };
}

/** True if YYYY-MM-DD `date` falls inside the inclusive `[from, to]` filter. */
export function inReportDateRange(date: string, from: string | null, to: string | null): boolean {
  if (!date) return false;
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDayWithWeekday(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${WEEKDAYS[dt.getUTCDay()]}, ${d} ${MONTHS[m - 1]} ${y}`;
}

function formatDayShort(dateStr: string, withYear: boolean): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return withYear ? `${d} ${MONTHS[m - 1]} ${y}` : `${d} ${MONTHS[m - 1]}`;
}

/** Human-readable period label, e.g. "All time", "Wed, 23 Dec 2026", "1 Dec – 24 Dec 2026". */
export function formatReportPeriodLabel(from: string | null, to: string | null): string {
  if (!from && !to) return 'All time';
  if (from && to && from === to) return formatDayWithWeekday(from);
  if (from && to) {
    const sameYear = from.slice(0, 4) === to.slice(0, 4);
    return `${formatDayShort(from, !sameYear)} – ${formatDayShort(to, true)}`;
  }
  if (from) return `From ${formatDayShort(from, true)}`;
  return `Until ${formatDayShort(to!, true)}`;
}

/** Builds a safe query string for the chosen period (empty for all time). */
export function buildReportQueryString(from: string | null, to: string | null): string {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/** Descriptive CSV filename that includes the selected period. */
export function reportCsvFilename(from: string | null, to: string | null): string {
  if (!from && !to) return 'school-canteen-sales-report-all-time.csv';
  if (from && to && from === to) return `school-canteen-sales-report-${from}.csv`;
  if (from && to) return `school-canteen-sales-report-${from}-to-${to}.csv`;
  if (from) return `school-canteen-sales-report-from-${from}.csv`;
  return `school-canteen-sales-report-until-${to}.csv`;
}
