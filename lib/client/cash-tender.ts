/**
 * Working out the change on a cash payment from what the customer handed over. Pure: no I/O.
 *
 * None of this is sent to the server. A bill is recorded at what was due (`cashDueCents`), whatever
 * was handed over, so the drawer figures are the same with or without it.
 */
import { FIVE_CENTS_MESSAGE } from "@/lib/client/drawer";
import { parseCents } from "@/lib/client/money";
import { formatCents } from "@/lib/pricing";

/** Australian notes, in cents. */
const NOTES = [500, 1000, 2000, 5000, 10_000] as const;

/**
 * Amounts a customer is likely to hand over for a bill of `dueCents`: the next step up in each
 * note ($37.50 -> $40, $50, $100). The exact amount is left out; the screen offers it on its own.
 */
export function tenderSuggestions(dueCents: number): number[] {
  if (dueCents <= 0) return [];
  const next = NOTES.map((note) => (Math.floor(dueCents / note) + 1) * note);
  return [...new Set(next)].sort((a, b) => a - b);
}

export type TenderCheck =
  /** Nothing typed: the calculator is not in use, and nothing is held up. */
  | { state: "empty" }
  | { state: "invalid"; error: string }
  | { state: "short"; givenCents: number; shortCents: number }
  | { state: "ok"; givenCents: number; changeCents: number };

/** Checks what was typed as handed over against what is due: dollars, in 5c steps. */
export function checkTender(text: string, dueCents: number): TenderCheck {
  if (text.trim() === "") return { state: "empty" };
  const given = parseCents(text);
  if (given === null) return { state: "invalid", error: "Type the cash in dollars, like 50.00." };
  if (given % 5 !== 0) return { state: "invalid", error: FIVE_CENTS_MESSAGE };
  if (given < dueCents) return { state: "short", givenCents: given, shortCents: dueCents - given };
  return { state: "ok", givenCents: given, changeCents: given - dueCents };
}

/** Whether what was typed should hold up the payment: an amount that can't be read, or isn't enough. */
export function tenderBlocksPayment(check: TenderCheck): boolean {
  return check.state === "invalid" || check.state === "short";
}

/** 4000 -> "$40", 3750 -> "$37.50". For the quick buttons, where ".00" is only noise. */
export function tenderLabel(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : formatCents(cents);
}
