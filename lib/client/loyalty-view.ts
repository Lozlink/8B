/**
 * What the loyalty screens show: the Rewards row on a bill, the number pad for a mobile, the paid
 * toast, and Admin → Loyalty's forms. Pure: no I/O, no clock.
 */
import { formatAuMobile, normalizeAuMobile, paidMessage, progressText } from "@/lib/domain/loyalty";
import type {
  LoyaltyEventDTO,
  LoyaltyMemberDTO,
  LoyaltySettingsDTO,
  SessionDTO,
} from "@/lib/domain/types";
import { formatCents } from "@/lib/pricing";
import { ApiError } from "./api";
import { centsToField, parseCents } from "./money";

// ---------------------------------------------------------------------------
// The Rewards row on a bill
// ---------------------------------------------------------------------------

export type RewardsRowView =
  /** Loyalty is off, it isn't a table's bill, or the bill is paid or void: no row. */
  | { kind: "hidden" }
  /** Nobody on the bill: Add. */
  | { kind: "empty" }
  | {
      kind: "member";
      memberName: string;
      /** "Sam · 7 of 10" */
      title: string;
      /** "Free hour ready": offer Use it. */
      ready: string | null;
      /** "Free hour on this bill": it comes off through the discount's Remove. */
      onBill: string | null;
      /** A quiet note: another bill today earns nothing. */
      countedToday: string | null;
    };

export const COUNTED_TODAY_NOTE = "Already counted today";

export function rewardsRow(
  session: Pick<SessionDTO, "kind" | "status" | "loyalty">,
  settings: Pick<LoyaltySettingsDTO, "on" | "rewardName"> | null | undefined,
): RewardsRowView {
  if (!settings?.on) return { kind: "hidden" };
  if (session.kind !== "table") return { kind: "hidden" };
  if (session.status === "paid" || session.status === "void" || session.status === "combined") return { kind: "hidden" };
  const l = session.loyalty;
  if (!l) return { kind: "empty" };
  const m = l.member;
  return {
    kind: "member",
    memberName: m.name,
    title: memberLine(m),
    ready: !l.rewardOnBill && m.rewardsReady > 0 ? `${settings.rewardName} ready` : null,
    onBill: l.rewardOnBill ? `${settings.rewardName} on this bill` : null,
    countedToday: m.countedToday && !l.rewardOnBill ? COUNTED_TODAY_NOTE : null,
  };
}

/** "Sam · 7 of 10" */
export function memberLine(m: Pick<LoyaltyMemberDTO, "name" | "balance" | "target">): string {
  return `${m.name} · ${progressText(m.balance, m.target)}`;
}

/**
 * The toast once a member's bill turns paid on its own (a card on the Terminal, a Square POS cash
 * sale): built from the bill as it now reads. Null when paying it did nothing for loyalty.
 */
export function paidToastFromSession(
  s: Pick<SessionDTO, "status" | "loyalty">,
  settings: Pick<LoyaltySettingsDTO, "rewardName"> | null | undefined,
): string | null {
  if (s.status !== "paid") return null;
  const l = s.loyalty;
  if (!l || !l.outcome) return null;
  return paidMessage({
    outcome: l.outcome,
    memberName: l.member.name,
    balance: l.member.balance,
    target: l.member.target,
    rewardName: settings?.rewardName ?? "Reward",
  });
}

/**
 * A dialog the Rewards row opened, tied to the member who was on the bill then (null = nobody).
 *   add     — put a member on the bill
 *   remove  — take that member off
 *   replace — put that member's reward on in place of `discountName`
 */
export type RewardsDialog =
  | { kind: "add"; memberId: string | null }
  | { kind: "remove"; memberId: string }
  | { kind: "replace"; memberId: string; discountName: string };

/**
 * Whether a Rewards dialog still applies to the bill as it is now: the row is still shown, the same
 * member (or nobody) is on the bill, and for Replace the reward is still ready. Another iPad
 * changing the bill closes it rather than acting on someone else.
 */
export function rewardsDialogApplies(
  d: RewardsDialog,
  session: Pick<SessionDTO, "kind" | "status" | "loyalty">,
  settings: Pick<LoyaltySettingsDTO, "on" | "rewardName"> | null | undefined,
): boolean {
  const view = rewardsRow(session, settings);
  if (view.kind === "hidden") return false;
  if ((session.loyalty?.member.id ?? null) !== d.memberId) return false;
  return d.kind !== "replace" || (view.kind === "member" && view.ready !== null);
}

/** 409 `discount_present` on Use it: the name of the discount already on the bill. Null for any other error. */
export function discountPresentName(e: unknown): string | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.code !== "discount_present") return null;
  const name = e.detail?.name;
  return typeof name === "string" && name.trim() !== "" ? name : "the discount on this bill";
}

// ---------------------------------------------------------------------------
// Typing a mobile on the number pad
// ---------------------------------------------------------------------------

/** "04…" takes 10 digits; "614…" (the number with the country code) takes 11. */
export function phoneMaxDigits(digits: string): number {
  return digits.startsWith("61") ? 11 : 10;
}

/** Digits only, cut to the longest a mobile can be. */
export function cleanPhoneDigits(text: string): string {
  const d = text.replace(/\D/g, "");
  return d.slice(0, phoneMaxDigits(d));
}

/**
 * The number grouped the way it reads, as it is typed: "0412 345 678", "61 412 345 678".
 * Only for the person typing it: nowhere else shows a whole number.
 */
export function groupPhoneTyping(digits: string): string {
  const d = cleanPhoneDigits(digits);
  const whole = normalizeAuMobile(d);
  if (whole && d.startsWith("04")) return formatAuMobile(whole);
  const groups = d.startsWith("61") ? [2, 3, 3, 3] : [4, 3, 3];
  const out: string[] = [];
  let i = 0;
  for (const size of groups) {
    if (i >= d.length) break;
    out.push(d.slice(i, i + size));
    i += size;
  }
  return out.join(" ");
}

// ---------------------------------------------------------------------------
// Joining
// ---------------------------------------------------------------------------

export const MEMBER_NAME_MAX = 40;

export type NameCheck = { ok: true; name: string } | { ok: false; error: string | null };

/** A first name: 1–40 characters once trimmed. */
export function checkMemberName(text: string): NameCheck {
  const name = text.trim().replace(/\s+/g, " ");
  if (name === "") return { ok: false, error: null };
  if (name.length > MEMBER_NAME_MAX) return { ok: false, error: `Keep the name to ${MEMBER_NAME_MAX} characters.` };
  return { ok: true, name };
}

// ---------------------------------------------------------------------------
// Admin → Loyalty
// ---------------------------------------------------------------------------

export const VISITS_MIN = 2;
export const VISITS_MAX = 50;
export const MIN_MINUTES_MAX = 600;
export const REWARD_NAME_MAX = 60;
export const REWARD_MIN_CENTS = 100;
export const REWARD_MAX_CENTS = 100_000;

export interface LoyaltySettingsForm {
  on: boolean;
  visits: string;
  minMinutes: string;
  rewardName: string;
  rewardValue: string;
}

export function settingsForm(s: LoyaltySettingsDTO): LoyaltySettingsForm {
  return {
    on: s.on,
    visits: String(s.visits),
    minMinutes: String(s.minMinutes),
    rewardName: s.rewardName,
    rewardValue: centsToField(s.rewardCents),
  };
}

export type SettingsCheck = { ok: true; settings: LoyaltySettingsDTO } | { ok: false; error: string };

const WHOLE = /^\d+$/;

/** Checks the settings form the way the server will. */
export function checkSettingsForm(f: LoyaltySettingsForm): SettingsCheck {
  const visits = f.visits.trim();
  if (!WHOLE.test(visits) || Number(visits) < VISITS_MIN || Number(visits) > VISITS_MAX) {
    return { ok: false, error: `Visits per reward: a whole number from ${VISITS_MIN} to ${VISITS_MAX}.` };
  }
  const minutes = f.minMinutes.trim();
  if (!WHOLE.test(minutes) || Number(minutes) > MIN_MINUTES_MAX) {
    return { ok: false, error: `Minimum minutes: a whole number from 0 to ${MIN_MINUTES_MAX}.` };
  }
  const rewardName = f.rewardName.trim();
  if (rewardName === "") return { ok: false, error: "Give the reward a name." };
  if (rewardName.length > REWARD_NAME_MAX) return { ok: false, error: `Keep the reward's name to ${REWARD_NAME_MAX} characters.` };
  const cents = parseCents(f.rewardValue);
  if (cents === null) return { ok: false, error: "Type the reward's value in dollars, like 25.00." };
  if (cents < REWARD_MIN_CENTS || cents > REWARD_MAX_CENTS) {
    return { ok: false, error: `The reward is worth ${formatCents(REWARD_MIN_CENTS)} to ${formatCents(REWARD_MAX_CENTS)}.` };
  }
  return {
    ok: true,
    settings: { on: f.on, visits: Number(visits), minMinutes: Number(minutes), rewardName, rewardCents: cents },
  };
}

export function sameSettings(a: LoyaltySettingsDTO, b: LoyaltySettingsDTO): boolean {
  return (
    a.on === b.on &&
    a.visits === b.visits &&
    a.minMinutes === b.minMinutes &&
    a.rewardName === b.rewardName &&
    a.rewardCents === b.rewardCents
  );
}

export const ADJUST_MAX = 1000;

export type AdjustCheck = { ok: true; delta: number } | { ok: false; error: string | null };

/** "Add" or "Take away" a whole number of visits, 1 to 1000. */
export function checkAdjust(direction: "add" | "remove", text: string): AdjustCheck {
  const t = text.trim();
  if (t === "") return { ok: false, error: null };
  if (!WHOLE.test(t) || Number(t) < 1 || Number(t) > ADJUST_MAX) {
    return { ok: false, error: `A whole number of visits, 1 to ${ADJUST_MAX}.` };
  }
  return { ok: true, delta: direction === "add" ? Number(t) : -Number(t) };
}

export type EditCheck =
  | { ok: true; changes: { name?: string; phone?: string } }
  | { ok: false; error: string | null };

/**
 * A manager's fix to a member: a name (1–40) and, if typed, a new mobile. Only what changed is
 * sent; nothing changed is not ok (and not an error either).
 */
export function checkMemberEdit(currentName: string, nameText: string, phoneText: string): EditCheck {
  const name = checkMemberName(nameText);
  if (!name.ok) return { ok: false, error: name.error ?? "Type a name." };
  const changes: { name?: string; phone?: string } = {};
  if (name.name !== currentName) changes.name = name.name;
  if (phoneText.trim() !== "") {
    const phone = normalizeAuMobile(phoneText);
    if (!phone) return { ok: false, error: "That isn't an Australian mobile number." };
    changes.phone = phone;
  }
  if (changes.name === undefined && changes.phone === undefined) return { ok: false, error: null };
  return { ok: true, changes };
}

const EVENT_LABEL: Record<LoyaltyEventDTO["kind"], string> = {
  visit: "Visit",
  redeem: "Reward used",
  reverse: "Reversed",
  adjust: "Adjusted",
};

export function eventLabel(kind: LoyaltyEventDTO["kind"]): string {
  return EVENT_LABEL[kind];
}

/** "+1", "−10", "0". A real minus sign, so it reads and lines up. */
export function signedDelta(n: number): string {
  if (n > 0) return `+${n}`;
  if (n < 0) return `−${Math.abs(n)}`;
  return "0";
}

/** "1 visit", "6 visits" */
export function visitsLabel(n: number): string {
  return `${n} visit${n === 1 ? "" : "s"}`;
}
