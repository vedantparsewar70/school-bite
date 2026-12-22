/** Client-safe filtering and price formatting for the staff Serve screen (one row per child). */
import { divisionOf } from './division';
import { formatINR } from './utils';

export interface ServeRowLike {
  studentName: string;
  rollNo?: string | null;
  studentCategory?: string | null;
  division?: string | null;
  served: boolean;
}

export type ServeStatusFilter = 'NOT_SERVED' | 'SERVED' | 'ALL';

export interface ServeFilter {
  status: ServeStatusFilter;
  /** 'ALL' or a category name: Pre-primary, Primary, Secondary. */
  category: string;
  /** 'ALL' or a division (A to H). */
  division?: string;
  /** Matches the child's name (any part) or roll number. */
  search: string;
}

export const DEFAULT_SERVE_FILTER: ServeFilter = { status: 'NOT_SERVED', category: 'ALL', division: 'ALL', search: '' };

const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

export function matchesServeFilter(row: ServeRowLike, filter: ServeFilter): boolean {
  if (filter.status === 'NOT_SERVED' && row.served) return false;
  if (filter.status === 'SERVED' && !row.served) return false;
  if (filter.category !== 'ALL' && norm(row.studentCategory) !== norm(filter.category)) return false;
  if (filter.division && filter.division !== 'ALL' && divisionOf(row.division) !== filter.division) return false;
  const q = norm(filter.search);
  if (!q) return true;
  const roll = norm(row.rollNo);
  // A number-only query matches the roll number exactly, or the start of the name/roll text.
  if (/^\d+$/.test(q) && roll === q) return true;
  return norm(row.studentName).includes(q) || (roll !== '' && roll.startsWith(q));
}

export function filterServeRows<T extends ServeRowLike>(rows: T[], filter: ServeFilter): T[] {
  return rows.filter((r) => matchesServeFilter(r, filter));
}

/** "Served X / Y" for the chosen category (search and status filters do not change the counter). */
export function serveCounter(rows: ServeRowLike[], category = 'ALL'): { served: number; total: number } {
  const inCategory = rows.filter((r) => category === 'ALL' || norm(r.studentCategory) === norm(category));
  return { served: inCategory.filter((r) => r.served).length, total: inCategory.length };
}

export interface ServeLinePriceInput {
  quantity?: number | null;
  unitPrice?: number | null;
  totalPrice?: number | null;
  /** Legacy teacher order item field (used only when unitPrice/totalPrice are absent). */
  price?: number | null;
  isExtra?: boolean;
}

function toFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Saved paid price for one order line (from its snapshot fields only, never the current menu price).
 * Falls back between unitPrice and totalPrice only when one of them is missing.
 */
export function savedLinePrices(
  item: { unitPrice?: unknown; totalPrice?: unknown; price?: unknown },
  quantity: number,
  allowLegacyPriceField = false
): { unitPrice: number | null; totalPrice: number | null } {
  const qty = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
  const rawUnit = item.unitPrice !== undefined && item.unitPrice !== null && item.unitPrice !== ''
    ? item.unitPrice
    : allowLegacyPriceField
      ? item.price
      : undefined;
  const parsedUnit = toFiniteNumber(rawUnit);
  const parsedTotal = toFiniteNumber(item.totalPrice);
  const unitPrice = parsedUnit !== null ? parsedUnit : parsedTotal !== null ? parsedTotal / qty : null;
  const totalPrice = parsedTotal !== null ? parsedTotal : parsedUnit !== null ? parsedUnit * qty : null;
  return { unitPrice, totalPrice };
}

/** The paid total for one displayed line, from its saved snapshot fields. */
export function serveLineTotal(item: ServeLinePriceInput, allowLegacyPriceField = false): number | null {
  const qty = Number(item.quantity || 1);
  return savedLinePrices(item, qty, allowLegacyPriceField).totalPrice;
}

/** Row total shown when a child row has extras (null if no extras or any line lacks a saved price). */
export function serveRowExtrasTotal(meals: ServeLinePriceInput[]): number | null {
  if (!meals.some((m) => m.isExtra)) return null;
  let total = 0;
  for (const m of meals) {
    const line = serveLineTotal(m);
    if (line === null) return null;
    total += line;
  }
  return total;
}

/** Formats the quantity + paid price suffix, e.g. "· ₹75", "×2 · ₹150", or "×2" when no price was saved. */
export function formatServeLineMeta(item: ServeLinePriceInput, allowLegacyPriceField = false): string {
  const qty = Number(item.quantity || 1);
  const price = serveLineTotal(item, allowLegacyPriceField);
  const qtyPart = qty > 1 ? `×${qty}` : '';
  const pricePart = price !== null ? `· ${formatINR(price)}` : '';
  return [qtyPart, pricePart].filter(Boolean).join(' ');
}
