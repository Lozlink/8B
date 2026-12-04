/** Loyalty helpers shared by the server and the screens. Pure. */
import type { LoyaltyOutcome } from "./types";

/**
 * An Australian mobile as stored: "04XXXXXXXX". Takes what staff type ("0412 345 678",
 * "+61 412 345 678", "61412345678", "412 345 678" is NOT accepted) and returns null when it isn't one.
 */
export function normalizeAuMobile(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, "");
  let local: string;
  if (/^\+614\d{8}$/.test(digits)) local = `0${digits.slice(3)}`;
  else if (/^614\d{8}$/.test(digits)) local = `0${digits.slice(2)}`;
  else local = digits;
  return /^04\d{8}$/.test(local) ? local : null;
}

/** "04xx xxx 123": all a screen ever shows of a stored number. "" for none. */
export function maskPhone(phone: string | null): string {
  if (!phone || !/^04\d{8}$/.test(phone)) return "";
  return `04xx xxx ${phone.slice(-3)}`;
}

/** "0412 345 678": how the number reads back to the person typing it, before it is sent. */
export function formatAuMobile(phone: string): string {
  return /^04\d{8}$/.test(phone) ? `${phone.slice(0, 4)} ${phone.slice(4, 7)} ${phone.slice(7)}` : phone;
}

/** "7 of 10". A balance below 0 (after an adjustment) reads as 0; one above the target is shown as it is. */
export function progressText(balance: number, target: number): string {
  return `${Math.max(0, balance)} of ${target}`;
}

/** What to tell staff once a member's bill is paid. */
export function paidMessage(p: { outcome: LoyaltyOutcome; memberName: string; balance: number; target: number; rewardName: string }): string {
  switch (p.outcome) {
    case "visit":
      return p.balance >= p.target
        ? `Visit ${progressText(p.balance, p.target)} counted. ${p.memberName} has a ${p.rewardName} ready.`
        : `Visit ${progressText(p.balance, p.target)} counted for ${p.memberName}.`;
    case "redeemed":
      return `${p.rewardName} used.`;
    case "already_counted":
      return `${p.memberName}'s visit was already counted today.`;
    case "too_short":
      return `Too short to count as a visit for ${p.memberName}.`;
  }
}
