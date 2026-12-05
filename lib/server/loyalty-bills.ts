import "server-only";
import { assertCan } from "@/lib/domain/machine";
import { normalizeAuMobile, progressText } from "@/lib/domain/loyalty";
import type { LoyaltyMemberDTO, SessionLoyaltyDTO } from "@/lib/domain/types";
import { audit } from "./audit";
import type { Actor, Manager } from "./auth";
import { db, withTx, type Db, type Tx } from "./db";
import { AppError, badRequest, conflict, notFound } from "./errors";
import {
  MEMBER_NOT_FOUND,
  MEMBER_REMOVED,
  NOT_A_MOBILE,
  cleanMemberName,
  loadMember,
  lockMember,
  loyaltyContext,
  loyaltyOff,
  loyaltyReason,
  memberByPhone,
  type LoyaltyContext,
  type MemberLockRow,
} from "./loyalty";
import { COMBINED_MESSAGE, type SessionRow } from "./repo";
import { billLabel, mustLock, repriceBill, requireDiscountable } from "./sessions";

/*
 * Loyalty on a bill: looking a member up, putting them on a table's bill or taking them off, and
 * using their reward as the bill's discount (docs/BATCH4-SPEC.md Part 1, "Staff flow" and "Using
 * a reward"). Also removing a member, because that takes them off every unpaid bill.
 *
 * Lock order, everywhere: the bill first, then the member. The ledger itself (loyalty.ts) is
 * written by the code that settles and reverses bills.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNPAID: readonly SessionRow["status"][] = ["running", "paused", "awaiting_payment"];

const by = (a: Pick<Actor, "staffId" | "deviceLabel">) => ({ actorStaffId: a.staffId, deviceLabel: a.deviceLabel });

const discountView = (s: Pick<SessionRow, "discount_id" | "discount_name" | "discount_kind" | "discount_value">) =>
  s.discount_kind ? { id: s.discount_id, name: s.discount_name, kind: s.discount_kind, value: s.discount_value } : null;

async function requireOn(q: Db): Promise<LoyaltyContext> {
  const ctx = await loyaltyContext(q, new Date());
  if (!ctx.settings.on) throw loyaltyOff();
  return ctx;
}

/** Members go on a table's bill that hasn't been paid. */
function requireMemberBill(s: SessionRow): void {
  if (s.kind === "counter") throw conflict("A counter sale doesn't earn visits. Rewards are for table bills.");
  if (s.kind === "part") throw conflict("A share of a split bill can't have a member. Use the bill it came from.");
  if (s.status === "paid") throw conflict("This bill has been paid, so its member can't change.");
  if (s.status === "void") throw conflict("This bill is void.");
}

async function sessionLoyalty(
  q: Db,
  s: Pick<SessionRow, "loyalty_member_id" | "loyalty_reward" | "loyalty_outcome">,
  ctx: LoyaltyContext,
): Promise<SessionLoyaltyDTO> {
  const member = s.loyalty_member_id ? await loadMember(q, s.loyalty_member_id, ctx) : null;
  if (!member) throw new Error("the bill has no member");
  return { member, rewardOnBill: s.loyalty_reward, outcome: s.loyalty_outcome };
}

// ---------------------------------------------------------------------------
// Looking a member up
// ---------------------------------------------------------------------------

/** The member who joined with this number, or null. `phone` as typed. 400 if it isn't a mobile. */
export async function lookupMember(phoneIn: string): Promise<LoyaltyMemberDTO | null> {
  const phone = normalizeAuMobile(phoneIn);
  if (!phone) throw badRequest(NOT_A_MOBILE);
  const q = db();
  const ctx = await requireOn(q);
  return memberByPhone(q, phone, ctx);
}

// ---------------------------------------------------------------------------
// On and off a bill
// ---------------------------------------------------------------------------

interface MemberChange {
  next: SessionRow;
  /** The member's reward was on the bill and came off with them. */
  rewardReturned: boolean;
  /** After the change (re-priced when the reward came off a totalled bill). */
  totalCents: number | null;
  discountCents: number;
}

/**
 * Puts `member` on the bill, or with null takes the member off. If the bill carries the reward of
 * a member who is leaving it, the reward discount comes off in the same statement (the
 * `sessions_reward_is_member_discount` constraint forbids a reward with no member), under the same
 * rules as removeDiscount, and a totalled bill is re-priced. Caller holds the bill's lock and has
 * checked the bill can have a member.
 */
async function putMember(tx: Tx, s: SessionRow, actor: Actor, member: Pick<MemberLockRow, "id" | "name"> | null): Promise<MemberChange> {
  const rewardReturned = s.loyalty_reward && s.loyalty_member_id !== (member?.id ?? null);
  if (rewardReturned) {
    assertCan(s.status, "remove_discount");
    await requireDiscountable(tx, s);
  }
  const next: SessionRow = {
    ...s,
    loyalty_member_id: member ? member.id : null,
    loyalty_attached_by: member ? actor.staffId : null,
    // A bill with no name takes the member's.
    customer_name: member && !s.customer_name ? member.name : s.customer_name,
    ...(rewardReturned
      ? {
          discount_id: null,
          discount_name: null,
          discount_kind: null,
          discount_value: null,
          discount_by: null,
          discount_approved_by: null,
          discount_cents: 0,
          loyalty_reward: false,
        }
      : {}),
  };
  const reprice = rewardReturned && s.status === "awaiting_payment";
  // The name is part of what a card request tells Square (see setDetails in sessions.ts), so a
  // new name on a totalled bill skips an attempt number. Re-pricing skips one anyway.
  const skipAttempt = !reprice && s.status === "awaiting_payment" && next.customer_name !== s.customer_name ? 1 : 0;
  await tx`
    update public.sessions set
      loyalty_member_id = ${next.loyalty_member_id}, loyalty_attached_by = ${next.loyalty_attached_by},
      customer_name = ${next.customer_name},
      discount_id = ${next.discount_id}, discount_name = ${next.discount_name}, discount_kind = ${next.discount_kind},
      discount_value = ${next.discount_value}, discount_by = ${next.discount_by},
      discount_approved_by = ${next.discount_approved_by}, discount_cents = ${next.discount_cents},
      loyalty_reward = ${next.loyalty_reward},
      checkout_attempt = checkout_attempt + ${skipAttempt}
    where id = ${s.id}`;
  const bill = reprice ? await repriceBill(tx, next, actor, { changed: true }) : null;
  return {
    next,
    rewardReturned,
    totalCents: bill ? bill.totalCents : s.total_cents,
    discountCents: bill ? bill.discountCents : next.discount_cents,
  };
}

/** What the audit row says about a reward that came off with its member. */
function rewardAudit(s: SessionRow, change: MemberChange): { before: Record<string, unknown>; after: Record<string, unknown> } {
  if (!change.rewardReturned) return { before: {}, after: {} };
  return {
    before: { discount: discountView(s), discount_cents: s.discount_cents, total_cents: s.total_cents },
    after: { discount: null, discount_cents: change.discountCents, total_cents: change.totalCents, reward_returned: true },
  };
}

/**
 * Joins a new member with this number, or finds the member who already has it: two iPads joining
 * the same number at once get the same member. The row comes back locked.
 */
async function joinOrFind(tx: Tx, actor: Actor, phone: string, name: string): Promise<{ member: MemberLockRow; created: boolean }> {
  const [made] = await tx<{ id: string }[]>`
    insert into public.loyalty_members (phone, name, created_by)
    values (${phone}, ${name}, ${actor.staffId})
    on conflict (phone) where phone is not null do nothing
    returning id`;
  const [m] = await tx<MemberLockRow[]>`
    select id, name, phone, removed_at from public.loyalty_members where phone = ${phone} for update`;
  if (!m) throw new Error("the member with that number has gone");
  return { member: m, created: !!made };
}

export type AttachWho = { memberId: string } | { phone: string; name: string };

/** A new member's number and name, checked before anything is locked. Null when attaching by id. */
function joinDetails(who: AttachWho): { phone: string; name: string } | null {
  if ("memberId" in who) return null;
  const phone = normalizeAuMobile(who.phone);
  if (!phone) throw badRequest(NOT_A_MOBILE);
  return { phone, name: cleanMemberName(who.name) };
}

/**
 * Puts a member on a table's bill (running, paused or awaiting payment), replacing any member
 * already there and giving back that member's reward if it was on the bill. `{ phone, name }`
 * joins a new member, or attaches whoever already has the number. Attaching the member who is
 * already on the bill changes nothing.
 */
export async function attachMember(actor: Actor, sessionId: string, who: AttachWho): Promise<SessionLoyaltyDTO> {
  const join = joinDetails(who);
  return withTx(async (tx) => {
    const ctx = await requireOn(tx);
    const s = await mustLock(tx, sessionId);
    requireMemberBill(s);

    let member: MemberLockRow;
    let created = false;
    if (join) {
      ({ member, created } = await joinOrFind(tx, actor, join.phone, join.name));
    } else {
      const m = "memberId" in who ? await lockMember(tx, who.memberId) : null;
      if (!m) throw notFound(MEMBER_NOT_FOUND);
      if (m.removed_at) throw conflict(MEMBER_REMOVED);
      member = m;
    }
    if (s.loyalty_member_id === member.id) return sessionLoyalty(tx, s, ctx);

    // Member ids only, in this row and the one below: a member's name or number in the audit log
    // would outlive their removal. When the bill takes the member's name, the row says so without it.
    if (created) {
      await audit(tx, { ...by(actor), action: "loyalty.join", entity: "loyalty_member", entityId: member.id, after: { session_id: s.id } });
    }
    const change = await putMember(tx, s, actor, member);
    const reward = rewardAudit(s, change);
    await audit(tx, {
      ...by(actor),
      action: "session.loyalty_attach",
      entity: "session",
      entityId: s.id,
      before: { member_id: s.loyalty_member_id, ...reward.before },
      after: {
        member_id: member.id,
        member_created: created || undefined,
        name_from_member: change.next.customer_name !== s.customer_name || undefined,
        ...reward.after,
      },
    });
    return sessionLoyalty(tx, change.next, ctx);
  });
}

/** Takes the member off an unpaid bill. If their reward was on it, the discount comes off too. */
export async function detachMember(actor: Actor, sessionId: string): Promise<void> {
  await withTx(async (tx) => {
    await requireOn(tx);
    const s = await mustLock(tx, sessionId);
    requireMemberBill(s);
    // Already off (a second tap, or another iPad got there first).
    if (!s.loyalty_member_id) return;
    await takeMemberOff(tx, s, actor, null, null);
  });
}

async function takeMemberOff(tx: Tx, s: SessionRow, actor: Actor, manager: Manager | null, reason: string | null): Promise<void> {
  const change = await putMember(tx, s, actor, null);
  const reward = rewardAudit(s, change);
  await audit(tx, {
    ...by(actor),
    approvedByStaffId: manager?.id ?? null,
    action: "session.loyalty_detach",
    entity: "session",
    entityId: s.id,
    before: { member_id: s.loyalty_member_id, ...reward.before },
    after: { member_id: null, ...reward.after },
    reason,
  });
}

// ---------------------------------------------------------------------------
// Using a reward
// ---------------------------------------------------------------------------

/**
 * Puts the member's reward on the bill as its discount: an amount, named after the reward. Same
 * rules as setDiscount (no live card request, not during a Square POS cash hand-off, not once the
 * bill has shares split off it) and no manager PIN. A member can have as many rewards on unpaid
 * bills as their balance covers, checked with the member's row locked. Nothing goes on the ledger
 * until the bill is paid. Using the reward that is already on this bill changes nothing.
 */
export async function useReward(actor: Actor, sessionId: string, opts: { replaceDiscount: boolean }): Promise<SessionLoyaltyDTO> {
  return withTx(async (tx) => {
    const ctx = await requireOn(tx);
    const s = await mustLock(tx, sessionId);
    requireMemberBill(s);
    if (!s.loyalty_member_id) throw conflict("Add the member to the bill first.");
    if (s.loyalty_reward) return sessionLoyalty(tx, s, ctx);
    assertCan(s.status, "set_discount");
    await requireDiscountable(tx, s);

    const member = await lockMember(tx, s.loyalty_member_id);
    if (!member) throw new Error(`loyalty member ${s.loyalty_member_id} not found`);
    // A removed member can still be on a bill reopened after they left; they get nothing new.
    if (member.removed_at) throw conflict(MEMBER_REMOVED);
    const facts = await loadMember(tx, member.id, ctx);
    if (!facts) throw new Error(`loyalty member ${member.id} not found`);
    const { rewardName, rewardCents } = ctx.settings;
    if (facts.rewardsReady < 1) {
      const covered = Math.floor(Math.max(facts.balance, 0) / facts.target);
      throw new AppError(
        409,
        "reward_not_ready",
        covered > 0
          ? `${member.name}'s ${rewardName} is already on another bill.`
          : `${member.name} has ${progressText(facts.balance, facts.target)} visits. Not enough for a ${rewardName} yet.`,
      );
    }
    if (s.discount_kind && !opts.replaceDiscount) {
      throw new AppError(409, "discount_present", `This bill already has ${s.discount_name ?? "a discount"} on it.`, {
        name: s.discount_name,
      });
    }

    const next: SessionRow = {
      ...s,
      discount_id: null,
      discount_name: rewardName,
      discount_kind: "amount",
      discount_value: rewardCents,
      discount_by: actor.staffId,
      discount_approved_by: null,
      loyalty_reward: true,
    };
    await tx`
      update public.sessions set
        discount_id = null, discount_name = ${rewardName}, discount_kind = 'amount', discount_value = ${rewardCents},
        discount_by = ${actor.staffId}, discount_approved_by = null, loyalty_reward = true
      where id = ${s.id}`;
    // While the bill runs there is no total yet: the discount is worked out when it stops.
    const bill = s.status === "awaiting_payment" ? await repriceBill(tx, next, actor, { changed: true }) : null;
    await audit(tx, {
      ...by(actor),
      action: "session.use_reward",
      entity: "session",
      entityId: s.id,
      before: { discount: discountView(s), discount_cents: s.discount_cents, total_cents: s.total_cents },
      after: {
        member_id: member.id,
        discount: discountView(next),
        discount_cents: bill?.discountCents ?? 0,
        total_cents: bill ? bill.totalCents : s.total_cents,
      },
    });
    return sessionLoyalty(tx, next, ctx);
  });
}

// ---------------------------------------------------------------------------
// Removing a member (Admin → Loyalty; a manager, with a reason)
// ---------------------------------------------------------------------------

/** The member's bills that haven't been paid, including one that is waiting on another bill it was put on. */
async function unpaidBillsOf(q: Db, memberId: string): Promise<string[]> {
  const rows = await q<{ id: string }[]>`
    select id from public.sessions
    where loyalty_member_id = ${memberId} and status in ('running', 'paused', 'awaiting_payment', 'combined')
    order by id`;
  return rows.map((r) => r.id);
}

/**
 * Removes a member at their request: the number is cleared, the name becomes "Removed", and they
 * come off every unpaid bill (with their reward, if one is on it). Their past visits stay as
 * counts. If one of those bills can't be changed right now, nothing is changed and the 409 names
 * the bill. Can't be undone.
 *
 * A bill that has been put on another one counts as unpaid. The member comes off it like any
 * other, but a reward on it is that bill's discount, and its amount is part of what the other
 * bill owes: that one is refused until the bill is taken back off.
 */
export async function removeMember(actor: Actor, m: Manager, memberId: string, reasonIn: string): Promise<void> {
  const reason = loyaltyReason(reasonIn);
  if (!UUID_RE.test(memberId)) throw notFound(MEMBER_NOT_FOUND);
  await withTx(async (tx) => {
    // As lockSession does: a lock that can't be had in 4 s is a 409 to retry, not a hang.
    await tx`set local lock_timeout = '4s'`;
    // The bills first, then the member, the same order as everywhere else.
    const found = await unpaidBillsOf(tx, memberId);
    const bills: SessionRow[] = [];
    for (const id of found) {
      const s = await mustLock(tx, id, { combined: true });
      if (s.loyalty_member_id === memberId && (UNPAID.includes(s.status) || s.status === "combined")) bills.push(s);
    }
    const member = await lockMember(tx, memberId);
    if (!member) throw notFound(MEMBER_NOT_FOUND);
    if (member.removed_at) throw conflict("That member has already been removed.");
    // Nobody can put them on a bill now that their row is locked; one that did in between is a retry.
    const still = await unpaidBillsOf(tx, memberId);
    if (still.join() !== bills.map((s) => s.id).join()) {
      throw conflict("This member has just been put on a bill. Try again.");
    }

    for (const s of bills) {
      try {
        if (s.status === "combined" && s.loyalty_reward) throw conflict(COMBINED_MESSAGE);
        await takeMemberOff(tx, s, actor, m, `Member removed: ${reason}`.slice(0, 500));
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        throw conflict(`They're on the bill for ${await billLabel(tx, s)}, which can't be changed right now. ${e.message}`);
      }
    }
    await tx`
      update public.loyalty_members set
        phone = null, name = 'Removed', removed_at = now(), removed_by = ${actor.staffId},
        remove_approved_by = ${m.id}, remove_reason = ${reason}
      where id = ${member.id}`;
    await audit(tx, {
      actorStaffId: actor.staffId,
      approvedByStaffId: m.id,
      deviceLabel: actor.deviceLabel,
      action: "loyalty.remove",
      entity: "loyalty_member",
      entityId: member.id,
      after: { removed: true, bills: bills.length ? bills.map((s) => s.id) : undefined },
      reason,
    });
  });
}
