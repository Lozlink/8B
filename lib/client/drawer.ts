/**
 * The cash drawer's float count and paid in / paid out, as typed. Pure: no I/O, no clock.
 * Everything is integer cents in 5c steps, checked the way the server will.
 */
import { parseCents } from "@/lib/client/money";
import type { CashMovementKind } from "@/lib/domain/types";
import { formatDateTime } from "@/lib/format";
import { formatCents } from "@/lib/pricing";

/** The float is $0 to $100,000. */
export const FLOAT_MAX_CENTS = 10_000_000;
/** A paid in or out is 5c to $10,000. */
export const MOVE_MIN_CENTS = 5;
export const MOVE_MAX_CENTS = 1_000_000;
export const MOVE_REASON_MIN = 3;
export const MOVE_REASON_MAX = 200;
export const FLOAT_NOTE_MAX = 300;

export const FIVE_CENTS_MESSAGE = "Cash comes in 5c steps. Check the amount.";

export type FloatCountCheck =
  | { ok: true; floatCents: number; note: string | null }
  /** `error` is null while the field is empty, so a blank form isn't scolded. */
  | { ok: false; error: string | null };

/** Checks a float typed for the count: dollars, 5c steps, $0 to $100,000. */
export function checkFloatCount(amountText: string, noteText: string): FloatCountCheck {
  if (amountText.trim() === "") return { ok: false, error: null };
  const cents = parseCents(amountText);
  if (cents === null) return { ok: false, error: "Type the float in dollars, like 200.00." };
  if (cents % 5 !== 0) return { ok: false, error: FIVE_CENTS_MESSAGE };
  if (cents > FLOAT_MAX_CENTS) return { ok: false, error: `The most is ${formatCents(FLOAT_MAX_CENTS)}.` };
  const note = noteText.trim();
  if (note.length > FLOAT_NOTE_MAX) return { ok: false, error: `Keep the note to ${FLOAT_NOTE_MAX} characters.` };
  return { ok: true, floatCents: cents, note: note === "" ? null : note };
}

export type MovementCheck =
  | { ok: true; amountCents: number; reason: string }
  | { ok: false; error: string | null };

/** Checks a paid in or out: 5c to $10,000 in 5c steps, and a reason of 3 to 200 characters. */
export function checkMovement(amountText: string, reasonText: string): MovementCheck {
  if (amountText.trim() === "") return { ok: false, error: null };
  const cents = parseCents(amountText);
  if (cents === null) return { ok: false, error: "Type the amount in dollars, like 20.00." };
  if (cents % 5 !== 0) return { ok: false, error: FIVE_CENTS_MESSAGE };
  if (cents < MOVE_MIN_CENTS) return { ok: false, error: "The amount has to be more than nothing." };
  if (cents > MOVE_MAX_CENTS) return { ok: false, error: `The most is ${formatCents(MOVE_MAX_CENTS)}.` };
  const reason = reasonText.trim();
  if (reason.length === 0) return { ok: false, error: null };
  if (reason.length < MOVE_REASON_MIN) return { ok: false, error: "Say what it was for, a few words at least." };
  if (reason.length > MOVE_REASON_MAX) return { ok: false, error: `Keep the reason to ${MOVE_REASON_MAX} characters.` };
  return { ok: true, amountCents: cents, reason };
}

export function movementLabel(kind: CashMovementKind): string {
  return kind === "in" ? "Paid in" : "Paid out";
}

/** "counted Tue 1 Dec, 07:55 by Sam" */
export function countedByline(at: string, byName: string, tz: string): string {
  return `counted ${formatDateTime(at, tz)} by ${byName}`;
}

/** Where a close's float came from, for the report and the PDF. */
export function floatSourceText(floatCounted: { at: string; byName: string } | null, tz: string): string {
  return floatCounted ? `Counted when the day opened, ${formatDateTime(floatCounted.at, tz)} by ${floatCounted.byName}` : "Typed at close";
}
