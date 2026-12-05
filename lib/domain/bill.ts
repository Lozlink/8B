/**
 * Bill arithmetic shared by the server and the UI. Pure: no I/O.
 *
 * A bill is table time plus the items put on it. All amounts are integer cents, GST-inclusive.
 * Table hire is always taxed; an item is taxed unless its Square item has no tax attached.
 */
import { gstOf } from "@/lib/pricing";

export interface BillItem {
  unitCents: number;
  quantity: number;
  taxed: boolean;
}

export interface BillTotals {
  tableCents: number;
  itemsCents: number;
  totalCents: number;
  /** GST included in the total (one eleventh of the taxed part, rounded half up). */
  gstCents: number;
}

export function itemCents(i: Pick<BillItem, "unitCents" | "quantity">): number {
  return i.unitCents * i.quantity;
}

export function itemsCents(items: readonly BillItem[]): number {
  return items.reduce((sum, i) => sum + itemCents(i), 0);
}

/**
 * What to collect when a bill is paid in cash: the total rounded to the nearest 5c (1–2c down,
 * 3–4c up), as Australian cash is. Square refuses cash amounts that aren't a multiple of 5c.
 * Card payments are never rounded.
 */
export function cashDueCents(totalCents: number): number {
  return Math.round(totalCents / 5) * 5;
}

/**
 * What a discount takes off a bill that comes to `baseCents` before it: table time + items, plus
 * what any bills put on it brought.
 * percent: `value` is basis points (1000 = 10%), rounded half up to the cent.
 * amount:  `value` is cents, capped at the bill.
 * The server stores the result (sessions.discount_cents); the screens use this for live estimates.
 */
export function discountCentsFor(baseCents: number, kind: "percent" | "amount", value: number): number {
  if (baseCents <= 0 || value <= 0) return 0;
  if (kind === "amount") return Math.min(value, baseCents);
  return Math.min(baseCents, Math.floor((baseCents * value + 5000) / 10000));
}

export interface BillAdjustments {
  /** What the discount takes off (see `discountCentsFor`). */
  discountCents?: number;
  /** Money moved onto parts split off this bill. */
  splitOffCents?: number;
  /** What other bills put on this one brought with them (each one's own total). */
  combinedCents?: number;
  /** The GST already inside `combinedCents`: each of those bills works out its own. */
  combinedGstCents?: number;
}

/**
 * The bill: totalCents = tableCents + itemsCents + combinedCents − discountCents − splitOffCents.
 *
 * The discount and the split come off the whole of it: the bill's own table time and items, and
 * the bills put on it at what each brought. (A discount one of those bills had of its own is
 * already inside what it brought.) So the discount is capped at the whole bill, and a percentage is
 * worked out by the caller on `tableCents + itemsCents + combinedCents`.
 *
 * GST is one eleventh of the taxed share of what is left to pay. The discount and any split come
 * off every line in proportion: taxed and GST-free lines of the bill's own, and the bills put on
 * it, which bring the GST each of them worked out. For the usual bill, where everything is taxed
 * and nothing else is on it, that is simply one eleventh of the total.
 */
export function billTotals(tableCents: number, items: readonly BillItem[], adjust: BillAdjustments = {}): BillTotals & {
  discountCents: number;
  splitOffCents: number;
  combinedCents: number;
} {
  const all = itemsCents(items);
  const taxedItems = itemsCents(items.filter((i) => i.taxed));
  const base = tableCents + all;
  const combinedCents = Math.max(0, adjust.combinedCents ?? 0);
  const gross = base + combinedCents;
  const discountCents = Math.min(adjust.discountCents ?? 0, gross);
  const splitOffCents = Math.min(adjust.splitOffCents ?? 0, gross - discountCents);
  const totalCents = gross - discountCents - splitOffCents;
  // How much of what is left came from other bills, and how much is this bill's own lines.
  const combinedLeft = combinedCents === 0 ? 0 : Math.round((totalCents * combinedCents) / gross);
  const ownLeft = totalCents - combinedLeft;
  const taxedBase = tableCents + taxedItems;
  const taxedShare = base === 0 ? 0 : Math.round((ownLeft * taxedBase) / base);
  const combinedGst = Math.min(combinedCents, Math.max(0, adjust.combinedGstCents ?? 0));
  return {
    tableCents,
    itemsCents: all,
    discountCents,
    splitOffCents,
    combinedCents,
    totalCents,
    gstCents: gstOf(taxedShare) + (combinedCents === 0 ? 0 : Math.round((combinedGst * combinedLeft) / combinedCents)),
  };
}
