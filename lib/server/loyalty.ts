import "server-only";
import { currentBusinessDate, formatYMD } from "@/lib/domain/business-day";
import { maskPhone, normalizeAuMobile } from "@/lib/domain/loyalty";
import type {
  AdminLoyaltyDTO,
  AdminLoyaltyMemberDTO,
  LoyaltyEventDTO,
  LoyaltyMemberDTO,
  LoyaltyOutcome,
  LoyaltyPaidDTO,
  LoyaltySettingsDTO,
  LoyaltyWatchRowDTO,
  SessionLoyaltyDTO,
} from "@/lib/domain/types";
import { parseLocalTime } from "@/lib/pricing";
import { audit } from "./audit";
import type { Actor, Manager } from "./auth";
import { PG, db, pgCode, withTx, type Db, type Tx } from "./db";
import { AppError, badRequest, conflict, notFound } from "./errors";
import { COUNTER_LABEL, PART_FALLBACK_LABEL, type SessionRow } from "./repo";

/*
 * Loyalty: every N visits earns a reward (docs/BATCH4-SPEC.md, Part 1).
 *
 * This file is the ledger and its readers. It must not import sessions.ts or queries.ts: both of
 * those import it. What works on a bill (attach a member, use a reward) lives in loyalty-bills.ts.
 *
 * The hooks at the top are called from every place a bill becomes paid (sessions.ts markPaid and
 * applyWebhookCheckout, pos-cash.ts, and settleCombined for the bills paid with it) and from
 * reversePaid, inside the transaction that changes the bill and with the bill's row locked.
 */

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

interface LoyaltySettingsRow {
  loyalty_on: boolean;
  loyalty_visits: number;
  loyalty_min_minutes: number;
  loyalty_reward_name: string;
  loyalty_reward_cents: number;
}

export async function getLoyaltySettings(q: Db): Promise<LoyaltySettingsDTO> {
  const [r] = await q<LoyaltySettingsRow[]>`
    select loyalty_on, loyalty_visits, loyalty_min_minutes, loyalty_reward_name, loyalty_reward_cents
    from public.settings where id`;
  if (!r) throw new Error("settings row missing — run the reference-data migration");
  return {
    on: r.loyalty_on,
    visits: r.loyalty_visits,
    minMinutes: r.loyalty_min_minutes,
    rewardName: r.loyalty_reward_name,
    rewardCents: r.loyalty_reward_cents,
  };
}

// ---------------------------------------------------------------------------
// Hooks: called by the code that settles and reverses bills
// ---------------------------------------------------------------------------

/** What the hooks need to know about who is acting. Null = Square's webhook or a background check. */
export type LoyaltyActor = Pick<Actor, "staffId" | "deviceLabel"> | null;

/**
 * Loyalty must never stop a bill being paid or reversed. The work runs behind a savepoint: if it
 * fails, only the loyalty writes are undone, the failure is put on the audit log where a manager
 * will see it (it is one of the summary's "Needs attention" actions), and the bill goes through.
 */
async function guarded<T>(tx: Tx, s: SessionRow, what: string, work: (sp: Tx) => Promise<T>): Promise<T | null> {
  try {
    return (await tx.savepoint((sp) => work(sp))) as T;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[loyalty] ${what} failed for bill`, s.id, message);
    await audit(tx, {
      actorStaffId: null,
      deviceLabel: null,
      action: "loyalty.failed",
      entity: "session",
      entityId: s.id,
      after: { member_id: s.loyalty_member_id, step: what },
      reason: `Loyalty couldn't be updated for this bill (${what}): ${message}`.slice(0, 500),
    });
    return null;
  }
}

/**
 * A bill has just been marked paid. `s` is the bill as it was BEFORE the update (status
 * awaiting_payment), read under its lock. Answers what paying it did, or null when the bill has
 * no member, loyalty is off, or the update failed.
 */
export async function loyaltyOnPaid(tx: Tx, s: SessionRow, now = new Date()): Promise<LoyaltyPaidDTO | null> {
  if (!s.loyalty_member_id) return null;
  return guarded(tx, s, "count the visit", (sp) => recordLoyaltyOnPaid(sp, s, now));
}

/**
 * What paying a bill did for its member, read back afterwards, for the one place that settles a
 * bill without the hook's answer to hand (cash confirmed through Square POS while marking paid).
 * The bill is already paid by the time this runs, so it never throws: on any failure there is
 * simply no toast.
 */
export async function paidLoyalty(q: Db, sessionId: string): Promise<LoyaltyPaidDTO | null> {
  try {
    const rows = await q<Pick<SessionRow, "id" | "loyalty_member_id" | "loyalty_reward" | "loyalty_outcome">[]>`
      select id, loyalty_member_id, loyalty_reward, loyalty_outcome from public.sessions where id = ${sessionId}`;
    const row = rows[0];
    if (!row?.loyalty_member_id || !row.loyalty_outcome) return null;
    const on = (await loadSessionLoyalty(q, [row])).get(row.id);
    if (!on?.outcome) return null;
    const { rewardName } = await getLoyaltySettings(q);
    return { outcome: on.outcome, memberName: on.member.name, balance: on.member.balance, target: on.member.target, rewardName };
  } catch (e) {
    console.error("[loyalty] couldn't read back what paying did for bill", sessionId, e instanceof Error ? e.message : e);
    return null;
  }
}

/** A paid bill has just been reversed (back to awaiting payment). `s` is the bill before the update. */
export async function loyaltyOnReverse(tx: Tx, s: SessionRow, actor: LoyaltyActor, manager: Manager): Promise<void> {
  if (!s.loyalty_member_id) return;
  await guarded(tx, s, "take the visit back", (sp) => reverseLoyalty(sp, s, actor, manager));
}

// ---------------------------------------------------------------------------
// Shared: settings + business day, members, the ledger's sums
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MEMBER_NOT_FOUND = "That member isn't on the list.";
export const MEMBER_REMOVED = "That member has been removed.";
export const NOT_A_MOBILE = "That isn't an Australian mobile number.";
export const NUMBER_TAKEN = "Another member already has that number.";
export const MEMBER_NAME_MAX = 40;

/** Every staff-side loyalty action answers this while loyalty is switched off. */
export const loyaltyOff = () => new AppError(409, "loyalty_off", "Rewards are switched off.");

interface ContextRow extends LoyaltySettingsRow {
  timezone: string;
  business_day_start: string;
}

/** Loyalty's settings and the business day `now` falls in, from one read of the settings row. */
export interface LoyaltyContext {
  settings: LoyaltySettingsDTO;
  /** "2026-11-20": the business day `now` falls in, worked out as the drawer does (drawer.ts). */
  businessDate: string;
}

export async function loyaltyContext(q: Db, now: Date): Promise<LoyaltyContext> {
  const [r] = await q<ContextRow[]>`
    select loyalty_on, loyalty_visits, loyalty_min_minutes, loyalty_reward_name, loyalty_reward_cents,
           timezone, business_day_start::text as business_day_start
    from public.settings where id`;
  if (!r) throw new Error("settings row missing — run the reference-data migration");
  return {
    settings: {
      on: r.loyalty_on,
      visits: r.loyalty_visits,
      minMinutes: r.loyalty_min_minutes,
      rewardName: r.loyalty_reward_name,
      rewardCents: r.loyalty_reward_cents,
    },
    businessDate: formatYMD(currentBusinessDate(now, parseLocalTime(r.business_day_start), r.timezone)),
  };
}

/** A first name as staff typed it, made fit to keep: one line, single spaces, 1–40 characters. */
export function cleanMemberName(raw: string): string {
  // Control characters (a pasted tab or newline) would break the one-line places a name shows.
  const t = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.length < 1 || t.length > MEMBER_NAME_MAX) throw badRequest(`Type a first name, up to ${MEMBER_NAME_MAX} characters.`);
  return t;
}

export function loyaltyReason(raw: string): string {
  const t = raw.trim();
  if (t.length < 3) throw badRequest("A reason is required.");
  if (t.length > 500) throw badRequest("Keep the reason under 500 characters.");
  return t;
}

export interface MemberLockRow {
  id: string;
  name: string;
  /** Never sent to a screen or written to the audit log. */
  phone: string | null;
  removed_at: Date | null;
}

/**
 * Locks a member's row for the rest of the transaction. The balance, the one-visit-a-day rule and
 * the reward holds are all decided under it. Take it AFTER the bill's lock (every path does), so
 * two requests never wait on each other the other way round. Null for an unknown id.
 */
export async function lockMember(tx: Tx, id: string): Promise<MemberLockRow | null> {
  if (!UUID_RE.test(id)) return null;
  const [m] = await tx<MemberLockRow[]>`
    select id, name, phone, removed_at from public.loyalty_members where id = ${id} for update`;
  return m ?? null;
}

async function balanceOf(q: Db, memberId: string): Promise<number> {
  const [r] = await q<{ n: number }[]>`
    select coalesce(sum(delta), 0)::int as n from public.loyalty_events where member_id = ${memberId}`;
  return r?.n ?? 0;
}

/** A visit on that business day that no `reverse` row has undone. */
async function visitCountedOn(q: Db, memberId: string, businessDate: string): Promise<boolean> {
  const [r] = await q<{ yes: boolean }[]>`
    select exists (
      select 1 from public.loyalty_events v
      where v.member_id = ${memberId} and v.kind = 'visit' and v.business_date = ${businessDate}::date
        and not exists (select 1 from public.loyalty_events r where r.reverses = v.id)
    ) as yes`;
  return r?.yes === true;
}

interface MemberFactsRow {
  id: string;
  name: string;
  phone: string | null;
  balance: number;
  /** Unpaid bills carrying this member's reward, including one waiting on another bill it was put on. */
  held: number;
  counted_today: boolean;
}

/** What every screen shows about a member, over alias `m` (public.loyalty_members). */
const factsColumns = (q: Db, businessDate: string) => q`
  m.id, m.name, m.phone,
  coalesce((select sum(e.delta) from public.loyalty_events e where e.member_id = m.id), 0)::int as balance,
  (select count(*) from public.sessions s
   where s.loyalty_member_id = m.id and s.loyalty_reward
     and s.status in ('running', 'paused', 'awaiting_payment', 'combined'))::int as held,
  exists (
    select 1 from public.loyalty_events v
    where v.member_id = m.id and v.kind = 'visit' and v.business_date = ${businessDate}::date
      and not exists (select 1 from public.loyalty_events r where r.reverses = v.id)
  ) as counted_today`;

function memberDTO(r: MemberFactsRow, target: number): LoyaltyMemberDTO {
  // What the balance covers, less what is already sitting on unpaid bills. A negative balance
  // (after an adjustment) covers nothing.
  const covered = Math.floor(Math.max(r.balance, 0) / target);
  return {
    id: r.id,
    name: r.name,
    phoneMasked: maskPhone(r.phone),
    balance: r.balance,
    target,
    rewardsReady: Math.max(0, covered - r.held),
    countedToday: r.counted_today,
  };
}

async function loadMembers(q: Db, ids: readonly string[], ctx: LoyaltyContext): Promise<Map<string, LoyaltyMemberDTO>> {
  if (ids.length === 0) return new Map();
  const rows = await q<MemberFactsRow[]>`
    select ${factsColumns(q, ctx.businessDate)}
    from public.loyalty_members m where m.id = any(${[...ids]}::uuid[])`;
  return new Map(rows.map((r) => [r.id, memberDTO(r, ctx.settings.visits)]));
}

/** One member as the bill sheet shows them. */
export async function loadMember(q: Db, id: string, ctx: LoyaltyContext): Promise<LoyaltyMemberDTO | null> {
  return (await loadMembers(q, [id], ctx)).get(id) ?? null;
}

/** The member who joined with this number (04XXXXXXXX). A removed member has no number, so is never found. */
export async function memberByPhone(q: Db, phone: string, ctx: LoyaltyContext): Promise<LoyaltyMemberDTO | null> {
  const [r] = await q<MemberFactsRow[]>`
    select ${factsColumns(q, ctx.businessDate)} from public.loyalty_members m where m.phone = ${phone}`;
  return r ? memberDTO(r, ctx.settings.visits) : null;
}

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/**
 * Writes the ledger rows for a bill that has just been paid, and `sessions.loyalty_outcome`.
 * Rules (BATCH4-SPEC "What counts as a visit", "The ledger"):
 *   - the bill carries the member's reward (`s.loyalty_reward`) → a `redeem` row of −visits (N as
 *     it is now); outcome "redeemed". This happens EVEN WHEN LOYALTY IS SWITCHED OFF (or the
 *     member has since been removed): the discount was really given, and without the row the
 *     member could use the same reward again once loyalty is back on. A bill that uses a reward
 *     earns no visit.
 *   - otherwise nothing at all when loyalty is off (outcome stays null → return null), or when
 *     the member has been removed;
 *   - otherwise a `visit` row (+1) when billed minutes ≥ the minimum and the member has no
 *     un-reversed visit on this business day; else outcome "too_short" / "already_counted".
 * Lock the member's row first (`for update`): the one-a-day check and the balance depend on it.
 * Only ever called for a bill with a member, inside a savepoint (see `guarded`).
 */
export async function recordLoyaltyOnPaid(tx: Tx, s: SessionRow, now: Date): Promise<LoyaltyPaidDTO | null> {
  const memberId = s.loyalty_member_id;
  if (!memberId) return null;
  const { settings, businessDate } = await loyaltyContext(tx, now);
  if (!settings.on && !s.loyalty_reward) return null;
  const member = await lockMember(tx, memberId);
  if (!member) throw new Error(`loyalty member ${memberId} not found`);
  // Removed at their request (the bill was reopened after they left): what they had stays as it
  // is, and nothing new is added. A reward on the bill is still spent (see above).
  if (member.removed_at && !s.loyalty_reward) return null;

  let outcome: LoyaltyOutcome;
  if (s.loyalty_reward) {
    // The reward was given (it is the bill's discount), so it is spent: at what a reward costs now.
    await tx`
      insert into public.loyalty_events (member_id, kind, delta, session_id, business_date, staff_id)
      values (${memberId}, 'redeem', ${-settings.visits}, ${s.id}, ${businessDate}::date, ${s.discount_by})`;
    outcome = "redeemed";
  } else if (s.kind !== "table" || (s.billed_minutes ?? 0) < settings.minMinutes) {
    outcome = "too_short";
  } else if (await visitCountedOn(tx, memberId, businessDate)) {
    outcome = "already_counted";
  } else {
    // Counted against whoever put the member on the bill: the watch list is about who attaches.
    await tx`
      insert into public.loyalty_events (member_id, kind, delta, session_id, business_date, staff_id)
      values (${memberId}, 'visit', 1, ${s.id}, ${businessDate}::date, ${s.loyalty_attached_by})`;
    outcome = "visit";
  }
  await tx`update public.sessions set loyalty_outcome = ${outcome} where id = ${s.id}`;
  return {
    outcome,
    memberName: member.name,
    balance: await balanceOf(tx, memberId),
    target: settings.visits,
    rewardName: settings.rewardName,
  };
}

/**
 * Undoes what paying the bill wrote: a `reverse` row for each of the bill's `visit` and `redeem`
 * rows that hasn't been reversed already, and `loyalty_outcome` back to null. The reward stays on
 * the bill as its discount (a hold again).
 */
export async function reverseLoyalty(tx: Tx, s: SessionRow, actor: LoyaltyActor, manager: Manager): Promise<void> {
  // Rows for this bill are only written under the bill's lock, which the caller holds.
  const rows = await tx<{ id: string; member_id: string; delta: number }[]>`
    select e.id, e.member_id, e.delta from public.loyalty_events e
    where e.session_id = ${s.id} and e.kind in ('visit', 'redeem')
      and not exists (select 1 from public.loyalty_events r where r.reverses = e.id)
    order by e.created_at, e.id`;
  for (const id of [...new Set(rows.map((r) => r.member_id))].sort()) await lockMember(tx, id);
  for (const r of rows) {
    await tx`
      insert into public.loyalty_events (member_id, kind, delta, session_id, reverses, staff_id, approved_by, device_label)
      values (${r.member_id}, 'reverse', ${-r.delta}, ${s.id}, ${r.id}, ${actor?.staffId ?? null}, ${manager.id},
              ${actor?.deviceLabel ?? null})`;
  }
  await tx`update public.sessions set loyalty_outcome = null where id = ${s.id}`;
}

/**
 * The member on each of these bills, for `SessionDTO.loyalty`. Keyed by session id; bills with no
 * member are left out. One or two queries for the whole list, never one per bill.
 */
export async function loadSessionLoyalty(
  q: Db,
  rows: readonly Pick<SessionRow, "id" | "loyalty_member_id" | "loyalty_reward" | "loyalty_outcome">[],
): Promise<Map<string, SessionLoyaltyDTO>> {
  const out = new Map<string, SessionLoyaltyDTO>();
  const ids = [...new Set(rows.map((r) => r.loyalty_member_id).filter((x): x is string => !!x))];
  if (ids.length === 0) return out;
  const members = await loadMembers(q, ids, await loyaltyContext(q, new Date()));
  for (const r of rows) {
    const member = r.loyalty_member_id ? members.get(r.loyalty_member_id) : undefined;
    if (member) out.set(r.id, { member, rewardOnBill: r.loyalty_reward, outcome: r.loyalty_outcome });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Admin → Loyalty (a manager, inside Admin's unlock; every change with a reason)
// ---------------------------------------------------------------------------

const ADMIN_LIST_MAX = 100;
/** A member with this many visits from one staff member in the last 30 days is flagged. */
const WATCH_FLAG_VISITS = 5;

const byManager = (a: Actor, m: Manager) => ({ actorStaffId: a.staffId, approvedByStaffId: m.id, deviceLabel: a.deviceLabel });

interface AdminMemberRow extends MemberFactsRow {
  rewards_used: number;
  last_visit_at: Date | null;
  created_at: Date;
  created_by_name: string;
  removed_at: Date | null;
  removed_by_name: string | null;
  remove_reason: string | null;
}

const adminSelect = (q: Db, businessDate: string) => q`
  select ${factsColumns(q, businessDate)},
    (select count(*) from public.loyalty_events u
     where u.member_id = m.id and u.kind = 'redeem'
       and not exists (select 1 from public.loyalty_events r where r.reverses = u.id))::int as rewards_used,
    (select max(v.created_at) from public.loyalty_events v
     where v.member_id = m.id and v.kind = 'visit'
       and not exists (select 1 from public.loyalty_events r where r.reverses = v.id)) as last_visit_at,
    m.created_at, cb.name as created_by_name, m.removed_at, rb.name as removed_by_name, m.remove_reason
  from public.loyalty_members m
  join public.staff cb on cb.id = m.created_by
  left join public.staff rb on rb.id = m.removed_by`;

function adminMemberDTO(r: AdminMemberRow, target: number): AdminLoyaltyMemberDTO {
  return {
    ...memberDTO(r, target),
    rewardsUsed: r.rewards_used,
    lastVisitAt: r.last_visit_at ? r.last_visit_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    createdByName: r.created_by_name,
    removed: r.removed_at ? { at: r.removed_at.toISOString(), byName: r.removed_by_name ?? "", reason: r.remove_reason ?? "" } : null,
  };
}

async function adminMember(q: Db, id: string, ctx: LoyaltyContext): Promise<AdminLoyaltyMemberDTO | null> {
  if (!UUID_RE.test(id)) return null;
  const [r] = await q<AdminMemberRow[]>`${adminSelect(q, ctx.businessDate)} where m.id = ${id}`;
  return r ? adminMemberDTO(r, ctx.settings.visits) : null;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** `text`: part of a name, the last 3 digits of a number, or a whole number. Blank = everyone. */
function searchWhere(q: Db, text: string) {
  const t = text.trim();
  if (!t) return q`true`;
  const digits = t.replace(/[\s\-().]/g, "");
  if (/^\d{3}$/.test(digits)) return q`m.phone like ${`%${digits}`}`;
  const phone = normalizeAuMobile(t);
  if (phone) return q`m.phone = ${phone}`;
  return q`lower(m.name) like ${`%${escapeLike(t.toLowerCase())}%`}`;
}

/** Visits each staff member put on members in the last 30 days (un-reversed), most first. */
async function watchList(q: Db): Promise<LoyaltyWatchRowDTO[]> {
  const rows = await q<{ staff_id: string; staff_name: string; member_id: string; member_name: string; visits: number }[]>`
    select e.staff_id, st.name as staff_name, e.member_id, m.name as member_name, count(*)::int as visits
    from public.loyalty_events e
    join public.staff st on st.id = e.staff_id
    join public.loyalty_members m on m.id = e.member_id
    where e.kind = 'visit' and e.created_at >= now() - interval '30 days'
      and not exists (select 1 from public.loyalty_events r where r.reverses = e.id)
    group by e.staff_id, st.name, e.member_id, m.name`;
  const byStaff = new Map<string, LoyaltyWatchRowDTO>();
  for (const r of rows) {
    const w = byStaff.get(r.staff_id) ?? { staffId: r.staff_id, staffName: r.staff_name, visits: 0, flagged: [] };
    w.visits += r.visits;
    if (r.visits >= WATCH_FLAG_VISITS) w.flagged.push({ memberId: r.member_id, memberName: r.member_name, visits: r.visits });
    byStaff.set(r.staff_id, w);
  }
  const out = [...byStaff.values()];
  for (const w of out) w.flagged.sort((a, b) => b.visits - a.visits || a.memberName.localeCompare(b.memberName));
  return out.sort((a, b) => b.visits - a.visits || a.staffName.localeCompare(b.staffName));
}

/** GET /api/admin/loyalty. Members who have been removed are left out of the list. */
export async function getAdminLoyalty(search: string | null): Promise<AdminLoyaltyDTO> {
  const q = db();
  const ctx = await loyaltyContext(q, new Date());
  const [rows, [count], watch] = await Promise.all([
    q<AdminMemberRow[]>`
      ${adminSelect(q, ctx.businessDate)}
      where m.removed_at is null and ${searchWhere(q, search ?? "")}
      order by last_visit_at desc nulls last, m.created_at desc, m.id
      limit ${ADMIN_LIST_MAX}`,
    q<{ n: number }[]>`select count(*)::int as n from public.loyalty_members where removed_at is null`,
    watchList(q),
  ]);
  return {
    settings: ctx.settings,
    memberCount: count?.n ?? 0,
    members: rows.map((r) => adminMemberDTO(r, ctx.settings.visits)),
    watch,
  };
}

interface EventRow {
  id: string;
  kind: LoyaltyEventDTO["kind"];
  delta: number;
  created_at: Date;
  by_name: string | null;
  approved_by_name: string | null;
  reason: string | null;
  session_id: string | null;
  bill_label: string | null;
  reversed: boolean;
}

/** One member (removed or not) and their whole ledger, newest first. */
export async function getAdminLoyaltyMember(id: string): Promise<{ member: AdminLoyaltyMemberDTO; events: LoyaltyEventDTO[] }> {
  const q = db();
  const ctx = await loyaltyContext(q, new Date());
  const member = await adminMember(q, id, ctx);
  if (!member) throw notFound(MEMBER_NOT_FOUND);
  // The bill's label is worked out as queries.ts `billLabelSql` does.
  const rows = await q<EventRow[]>`
    select e.id, e.kind, e.delta, e.created_at, sb.name as by_name, ab.name as approved_by_name, e.reason, e.session_id,
           case
             when s.id is null then null
             when s.kind = 'counter' then ${COUNTER_LABEL}::text
             when s.kind = 'part' then coalesce(
               (select pi.name from public.session_items pi
                where pi.session_id = s.id and pi.kind = 'split' order by pi.added_at, pi.id limit 1),
               ${PART_FALLBACK_LABEL}::text)
             else coalesce(nullif((select string_agg(distinct t.name, ' → ')
                                   from public.session_intervals i join public.tables t on t.id = i.table_id
                                   where i.session_id = s.id), ''), 'Table')
           end as bill_label,
           exists (select 1 from public.loyalty_events r where r.reverses = e.id) as reversed
    from public.loyalty_events e
    left join public.sessions s on s.id = e.session_id
    left join public.staff sb on sb.id = e.staff_id
    left join public.staff ab on ab.id = e.approved_by
    where e.member_id = ${member.id}
    order by e.created_at desc, e.id desc`;
  return {
    member,
    events: rows.map(
      (r): LoyaltyEventDTO => ({
        id: r.id,
        kind: r.kind,
        delta: r.delta,
        at: r.created_at.toISOString(),
        byName: r.by_name,
        approvedByName: r.approved_by_name,
        reason: r.reason,
        sessionId: r.session_id,
        billLabel: r.bill_label,
        reversed: r.reversed,
      }),
    ),
  };
}

/** The settings as the migration allows them, or a 400 that says what's wrong. */
function checkSettings(s: LoyaltySettingsDTO): LoyaltySettingsDTO {
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);
  if (typeof s.on !== "boolean") throw badRequest("Say whether rewards are on or off.");
  if (!whole(s.visits) || s.visits < 2 || s.visits > 50) throw badRequest("Visits per reward must be a whole number from 2 to 50.");
  if (!whole(s.minMinutes) || s.minMinutes < 0 || s.minMinutes > 600) {
    throw badRequest("The shortest bill that counts must be from 0 to 600 minutes.");
  }
  const rewardName = typeof s.rewardName === "string" ? s.rewardName.replace(/\s+/g, " ").trim() : "";
  if (rewardName.length < 1 || rewardName.length > 60) throw badRequest("Give the reward a name, up to 60 characters.");
  if (!whole(s.rewardCents) || s.rewardCents < 100 || s.rewardCents > 100_000) {
    throw badRequest("The reward must be worth from $1 to $1,000, in whole cents.");
  }
  return { on: s.on, visits: s.visits, minMinutes: s.minMinutes, rewardName, rewardCents: s.rewardCents };
}

/** Applies from now on: nobody's ledger is rewritten. Saving what is already there writes nothing. */
export async function saveLoyaltySettings(actor: Actor, m: Manager, input: LoyaltySettingsDTO, reasonIn: string): Promise<void> {
  const reason = loyaltyReason(reasonIn);
  const next = checkSettings(input);
  await withTx(async (tx) => {
    await tx`set local lock_timeout = '4s'`;
    const [r] = await tx<LoyaltySettingsRow[]>`
      select loyalty_on, loyalty_visits, loyalty_min_minutes, loyalty_reward_name, loyalty_reward_cents
      from public.settings where id for update`;
    if (!r) throw new Error("settings row missing — run the reference-data migration");
    const before: LoyaltySettingsDTO = {
      on: r.loyalty_on,
      visits: r.loyalty_visits,
      minMinutes: r.loyalty_min_minutes,
      rewardName: r.loyalty_reward_name,
      rewardCents: r.loyalty_reward_cents,
    };
    if (
      before.on === next.on &&
      before.visits === next.visits &&
      before.minMinutes === next.minMinutes &&
      before.rewardName === next.rewardName &&
      before.rewardCents === next.rewardCents
    ) {
      return;
    }
    await tx`
      update public.settings set
        loyalty_on = ${next.on}, loyalty_visits = ${next.visits}, loyalty_min_minutes = ${next.minMinutes},
        loyalty_reward_name = ${next.rewardName}, loyalty_reward_cents = ${next.rewardCents}
      where id`;
    await audit(tx, { ...byManager(actor, m), action: "loyalty.settings", entity: "settings", entityId: null, before, after: next, reason });
  });
}

/** Adds (or, negative, takes away) visits: an `adjust` row on the ledger. */
export async function adjustMember(actor: Actor, m: Manager, memberId: string, delta: number, reasonIn: string): Promise<AdminLoyaltyMemberDTO> {
  const reason = loyaltyReason(reasonIn);
  if (!Number.isInteger(delta) || delta === 0 || delta < -1000 || delta > 1000) {
    throw badRequest("Adjust by a whole number of visits from -1000 to 1000, not 0.");
  }
  return withTx(async (tx) => {
    await tx`set local lock_timeout = '4s'`;
    const member = await lockMember(tx, memberId);
    if (!member) throw notFound(MEMBER_NOT_FOUND);
    if (member.removed_at) throw conflict(MEMBER_REMOVED);
    const before = await balanceOf(tx, member.id);
    const [row] = await tx<{ id: string }[]>`
      insert into public.loyalty_events (member_id, kind, delta, staff_id, approved_by, device_label, reason)
      values (${member.id}, 'adjust', ${delta}, ${actor.staffId}, ${m.id}, ${actor.deviceLabel}, ${reason})
      returning id`;
    await audit(tx, {
      ...byManager(actor, m),
      action: "loyalty.adjust",
      entity: "loyalty_member",
      entityId: member.id,
      before: { balance: before },
      after: { event_id: row.id, delta, balance: before + delta },
      reason,
    });
    const out = await adminMember(tx, member.id, await loyaltyContext(tx, new Date()));
    if (!out) throw new Error(`loyalty member ${member.id} vanished`);
    return out;
  });
}

/**
 * Fixes a member's name and/or number. 409 if another member has the number. The audit row says
 * what changed, never the number itself (nor the name: a member can later ask to be forgotten).
 */
export async function editMember(
  actor: Actor,
  m: Manager,
  memberId: string,
  changes: { name?: string; phone?: string },
  reasonIn: string,
): Promise<AdminLoyaltyMemberDTO> {
  const reason = loyaltyReason(reasonIn);
  const name = changes.name === undefined ? undefined : cleanMemberName(changes.name);
  let phone: string | undefined;
  if (changes.phone !== undefined) {
    const p = normalizeAuMobile(changes.phone);
    if (!p) throw badRequest(NOT_A_MOBILE);
    phone = p;
  }
  if (name === undefined && phone === undefined) throw badRequest("Change the name or the number.");
  return withTx(async (tx) => {
    await tx`set local lock_timeout = '4s'`;
    const member = await lockMember(tx, memberId);
    if (!member) throw notFound(MEMBER_NOT_FOUND);
    if (member.removed_at) throw conflict(MEMBER_REMOVED);
    const nextName = name ?? member.name;
    const nextPhone = phone ?? member.phone;
    const nameChanged = nextName !== member.name;
    const phoneChanged = nextPhone !== member.phone;
    if (nameChanged || phoneChanged) {
      if (phoneChanged) {
        const [other] = await tx<{ id: string }[]>`
          select id from public.loyalty_members where phone = ${nextPhone} and id <> ${member.id}`;
        if (other) throw conflict(NUMBER_TAKEN);
      }
      try {
        await tx`update public.loyalty_members set name = ${nextName}, phone = ${nextPhone} where id = ${member.id}`;
      } catch (e) {
        // Another member took the number between the check and the update.
        if (pgCode(e) === PG.UNIQUE) throw conflict(NUMBER_TAKEN);
        throw e;
      }
      await audit(tx, {
        ...byManager(actor, m),
        action: "loyalty.edit",
        entity: "loyalty_member",
        entityId: member.id,
        after: { name_changed: nameChanged || undefined, phone_changed: phoneChanged || undefined },
        reason,
      });
    }
    const out = await adminMember(tx, member.id, await loyaltyContext(tx, new Date()));
    if (!out) throw new Error(`loyalty member ${member.id} vanished`);
    return out;
  });
}
