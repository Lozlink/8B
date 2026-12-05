/** What staff see when bills are put on one another. Pure: no I/O. */
import { discountCentsFor } from "@/lib/domain/bill";
import { isCheckoutLive } from "@/lib/domain/machine";
import type { CombinedBillDTO, SessionDTO } from "@/lib/domain/types";
import { adjustmentsSummary, billCan, billTitle, sessionBill, withName, type BillView } from "./bill-view";

/** Shown in place of Void on a bill whose other bills have to come off first. */
export const VOID_BLOCKED_NOTE = "Take the other bills off before voiding this one.";

/**
 * true when the bills on this one have to be taken off before a manager can void it. They can
 * always come off, except when shares split off this bill have taken more than its own lines hold
 * (its table time and items, less its discount worked out on those alone). In that one case the
 * server lets the void through and writes them off with it, so Void is offered. The server works
 * out the same sum.
 */
export function voidNeedsTakeOff(s: SessionDTO): boolean {
  if (s.combined.length === 0) return false;
  const bill = sessionBill(s);
  if (!bill) return true;
  const own = bill.tableCents + bill.itemsCents;
  const ownDiscount = s.discount ? discountCentsFor(own, s.discount.kind, s.discount.value) : 0;
  return own - ownDiscount - bill.splitOffCents >= 0;
}

/** How many bills a table card or Unpaid row names before it just counts them. */
const HINT_NAMES = 2;

function onTerminal(s: Pick<SessionDTO, "checkout">): boolean {
  return !!s.checkout && isCheckoutLive(s.checkout.status);
}

/**
 * Whether "Add another bill" is on offer: awaiting payment, a table or counter bill (never a share
 * of a split bill), something to pay, and no card request live on the Terminal. (A cash handoff in
 * progress is the sheet's to check.)
 */
export function canOfferCombine(s: SessionDTO): boolean {
  return billCan(s, "combine") && (s.totalCents ?? 0) > 0 && !onTerminal(s);
}

/**
 * The bills that can be put on `bill`, in the order given: every other bill awaiting payment,
 * leaving out its own parts (those are merged back), bills that have others on them, bills with a
 * card request live, and bills with nothing to pay.
 */
export function combineCandidates(bill: Pick<SessionDTO, "id" | "parts">, unpaid: readonly SessionDTO[]): SessionDTO[] {
  return unpaid.filter(
    (s) =>
      s.id !== bill.id &&
      s.status === "awaiting_payment" &&
      s.splitOfId !== bill.id &&
      !bill.parts.some((p) => p.id === s.id) &&
      s.combined.length === 0 &&
      !onTerminal(s) &&
      (s.totalCents ?? 0) > 0,
  );
}

/** The small line under a bill's name in the list: the time billed for a table's bill. Null for the rest. */
export function billedLine(s: { kind: SessionDTO["kind"]; billedMinutes: number | null }): string | null {
  return s.kind === "table" && s.billedMinutes !== null && s.billedMinutes > 0 ? `${s.billedMinutes} min billed` : null;
}

/** "Table 5 · Sam": what a bill on this one is called. */
export function combinedName(c: Pick<CombinedBillDTO, "label" | "customerName">): string {
  return withName(c.label, c.customerName);
}

/** Whether the bills on this one can be taken off: it is awaiting payment with nothing live on the Terminal. */
export function canTakeOff(s: Pick<SessionDTO, "status" | "checkout" | "combined">): boolean {
  return s.status === "awaiting_payment" && s.combined.length > 0 && !onTerminal(s);
}

/** "+ Table 5", "+ Table 5, Counter sale", or "+ 3 other bills": a hint that the amount includes other bills. Null when it doesn't. */
export function combinedHint(s: Pick<SessionDTO, "combined">): string | null {
  const n = s.combined.length;
  if (n === 0) return null;
  if (n > HINT_NAMES) return `+ ${n} other bills`;
  return `+ ${s.combined.map((c) => c.label).join(", ")}`;
}

/** The discount / paid separately summary with the combined hint after it. Null when there is nothing to say. */
export function summaryNote(bill: Pick<BillView, "discountCents" | "splitOffCents" | "estimate">, s: Pick<SessionDTO, "combined">): string | null {
  const parts = [adjustmentsSummary(bill), combinedHint(s)].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** true for a bill that sits on another one: still unpaid on it, or paid with it. */
export function isOnAnotherBill(s: Pick<SessionDTO, "status" | "combinedInto">): boolean {
  return s.combinedInto !== null && (s.status === "combined" || s.status === "paid");
}

/** Where a bill that is on another bill is: "On the bill for Table 3", or "Paid on the bill for Table 3 · Sam". Null for any other bill. */
export function combinedIntoLine(s: Pick<SessionDTO, "status" | "combinedInto">): string | null {
  if (!s.combinedInto || !isOnAnotherBill(s)) return null;
  const where = `the bill for ${withName(s.combinedInto.label, s.combinedInto.customerName)}`;
  return s.status === "paid" ? `Paid on ${where}` : `On ${where}`;
}

/** What a bill that was just added reads as in the toast: "Table 5 · Sam added". */
export function addedMessage(s: Pick<SessionDTO, "kind" | "label" | "intervals" | "customerName">): string {
  return `${billTitle(s)} added`;
}
