import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import { T0, at, audits, awaitingPayment, expectBillAddsUp, getSession, seedDiscount } from "./helpers/util";
import { withTx } from "@/lib/server/db";
import { AppError } from "@/lib/server/errors";
import { adjustMember } from "@/lib/server/loyalty";
import { attachMember, detachMember, lookupMember, removeMember, useReward } from "@/lib/server/loyalty-bills";
import { handlePosReturn, markPaidCheckingPos, startCashHandoff } from "@/lib/server/pos-cash";
import { getFloor } from "@/lib/server/queries";
import {
  applyWebhookCheckout,
  chargeCard,
  markPaid,
  openCounterSale,
  removeDiscount,
  reversePaid,
  setDiscount,
  splitBill,
  startSession,
  stopSession,
  transferSession,
} from "@/lib/server/sessions";

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
});
afterAll(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.reset();
  vi.restoreAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await h.sql`update public.settings set loyalty_on = true`;
});

interface LedgerRow {
  id: string;
  kind: "visit" | "redeem" | "reverse" | "adjust";
  delta: number;
  session_id: string | null;
  reverses: string | null;
  staff_id: string | null;
  approved_by: string | null;
  business_date: string | null;
}

const ledger = (memberId: string) =>
  h.sql<LedgerRow[]>`
    select id, kind, delta, session_id, reverses, staff_id, approved_by, business_date::text as business_date
    from public.loyalty_events where member_id = ${memberId} order by created_at, id`;

const sessionLedger = (sessionId: string) =>
  h.sql<LedgerRow[]>`
    select id, kind, delta, session_id, reverses, staff_id, approved_by, business_date::text as business_date
    from public.loyalty_events where session_id = ${sessionId} order by created_at, id`;

const balance = async (memberId: string) => (await ledger(memberId)).reduce((a, r) => a + r.delta, 0);

/** Joins "Sam" with 0412 345 678 on this bill (or attaches Sam, if Sam has joined already). Returns the member id. */
async function joinSam(sessionId: string, phone = "0412 345 678", name = "Sam"): Promise<string> {
  return (await attachMember(h.staff.actor, sessionId, { phone, name })).member.id;
}

/** Banks visits straight onto the ledger the way a manager would. */
const bank = (memberId: string, visits: number) =>
  adjustMember(h.staff.managerActor, h.staff.manager, memberId, visits, "Carried over from the paper card");

const payCash = (id: string, minutesAfterT0 = 100) => markPaid(h.staff.managerActor, id, "cash", { cardConfirmed: false }, at(minutesAfterT0));
const payCard = (id: string, minutesAfterT0 = 100) => markPaid(h.staff.managerActor, id, "card", { cardConfirmed: true }, at(minutesAfterT0));
const reverse = (id: string) => reversePaid(h.staff.managerActor, h.staff.manager, id, "Wrong bill");

/** The error a call failed with, so its status, code and words can be checked. */
async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error("expected the call to fail");
}

// --- Square POS hand-off (as in pos-cash.test.ts) ---
const PREFIX = "square-commerce-v1://payment/create?data=";
const linkData = (url: string) => JSON.parse(decodeURIComponent(url.slice(PREFIX.length))) as { state: string; notes: string };
const okCallback = (state: string, transactionId: string) =>
  JSON.stringify({ status: "ok", client_transaction_id: "client-1", transaction_id: transactionId, state });

describe("L1. a visit is counted on every path that pays a bill", () => {
  it("staff Mark paid, cash: one visit, against whoever attached the member, on the business day it was paid", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    // A manager takes the money; the visit still goes against the staff member who attached Sam.
    const out = await payCash(id);
    expect(out).toMatchObject({
      kind: "paid",
      loyalty: { outcome: "visit", memberName: "Sam", balance: 1, target: 10, rewardName: "Free hour" },
    });
    expect(await ledger(memberId)).toEqual([
      expect.objectContaining({ kind: "visit", delta: 1, session_id: id, staff_id: h.staff.actor.staffId, business_date: "2026-11-20", reverses: null }),
    ]);
    expect(await getSession(h, id)).toMatchObject({ status: "paid", loyalty_outcome: "visit", loyalty_member_id: memberId });
  });

  it("staff Mark paid, card", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    const out = await payCard(id);
    expect(out).toMatchObject({ kind: "paid", method: "card", loyalty: { outcome: "visit", balance: 1 } });
    expect((await ledger(memberId)).map((r) => [r.kind, r.delta, r.session_id])).toEqual([["visit", 1, id]]);
    expect((await getSession(h, id)).loyalty_outcome).toBe("visit");
  });

  it("the Terminal: Square's webhook (or the Square check) completing the card request", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await chargeCard(h.staff.actor, id);
    await withTx((tx) => applyWebhookCheckout(tx, { id: "chk_1", status: "COMPLETED", referenceId: id, cancelReason: null, amountCents: null }));
    expect(await getSession(h, id)).toMatchObject({ status: "paid", settled_via: "square_webhook", loyalty_outcome: "visit" });
    const rows = await ledger(memberId);
    expect(rows).toEqual([expect.objectContaining({ kind: "visit", delta: 1, session_id: id, staff_id: h.staff.actor.staffId })]);
    expect(rows[0].business_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("cash confirmed through the Square POS hand-off", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    const out = await startCashHandoff(h.staff.actor, id);
    const link = linkData(out.url);
    const sale = h.gateway.posSale({ amountCents: out.amountCents, note: link.notes });
    expect(await handlePosReturn(okCallback(link.state, sale.orderId))).toMatchObject({ result: "paid" });
    expect(await getSession(h, id)).toMatchObject({ status: "paid", settled_via: "square_api", loyalty_outcome: "visit" });
    expect((await ledger(memberId)).map((r) => [r.kind, r.delta, r.session_id, r.staff_id])).toEqual([["visit", 1, id, h.staff.actor.staffId]]);
  });

  it("Mark paid (cash) after a POS hand-off that finds the POS sale: one visit, and the answer carries it for the toast", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    const handoff = await startCashHandoff(h.staff.actor, id);
    h.gateway.posSale({ amountCents: handoff.amountCents, note: linkData(handoff.url).notes });

    const out = await markPaidCheckingPos(h.staff.managerActor, id, "cash", { cardConfirmed: false }, at(100));
    expect(out).toEqual({
      kind: "paid",
      method: "cash",
      via: "square_api",
      amountCents: 2500,
      loyalty: { outcome: "visit", memberName: "Sam", balance: 1, target: 10, rewardName: "Free hour" },
      warnings: [],
    });
    expect(await getSession(h, id)).toMatchObject({ status: "paid", settled_via: "square_api", loyalty_outcome: "visit" });
    expect((await ledger(memberId)).map((r) => [r.kind, r.delta, r.session_id, r.staff_id])).toEqual([["visit", 1, id, h.staff.actor.staffId]]);
  });

  it("…and with no member on the bill the answer has no loyalty at all", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const handoff = await startCashHandoff(h.staff.actor, id);
    h.gateway.posSale({ amountCents: handoff.amountCents, note: linkData(handoff.url).notes });
    const out = await markPaidCheckingPos(h.staff.actor, id, "cash", { cardConfirmed: false }, at(100));
    expect(out).toEqual({ kind: "paid", method: "cash", via: "square_api", amountCents: 2500, warnings: [] });
    const [n] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.loyalty_events`;
    expect(n.n).toBe(0);
  });
});

describe("L2. what doesn't count", () => {
  it("too short: fewer billed minutes than the setting writes nothing and says so", async () => {
    await h.sql`update public.settings set loyalty_min_minutes = 90`;
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    const out = await payCash(id);
    expect(out).toMatchObject({ loyalty: { outcome: "too_short", balance: 0 } });
    expect(await ledger(memberId)).toEqual([]);
    expect((await getSession(h, id)).loyalty_outcome).toBe("too_short");
  });

  it("one visit a business day: a second bill that day says already counted; the next business day counts again", async () => {
    const a = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(a);
    await payCash(a, 100);
    const b = await awaitingPayment(h, "Table 2", 60);
    await attachMember(h.staff.actor, b, { memberId });
    // 02:00 the next morning is still the same business day (it starts at 06:00).
    expect(await payCash(b, 16 * 60)).toMatchObject({ loyalty: { outcome: "already_counted", balance: 1 } });
    expect((await getSession(h, b)).loyalty_outcome).toBe("already_counted");

    const c = await awaitingPayment(h, "Table 3", 60);
    await attachMember(h.staff.actor, c, { memberId });
    expect(await payCash(c, 24 * 60 + 100)).toMatchObject({ loyalty: { outcome: "visit", balance: 2 } });
    expect((await ledger(memberId)).map((r) => [r.kind, r.session_id, r.business_date])).toEqual([
      ["visit", a, "2026-11-20"],
      ["visit", c, "2026-11-21"],
    ]);
  });

  it("loyalty off: paying writes nothing and the outcome stays null; every staff action answers loyalty_off", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await h.sql`update public.settings set loyalty_on = false`;
    const out = await payCash(id);
    expect(out.kind).toBe("paid");
    expect("loyalty" in out).toBe(false);
    expect(await ledger(memberId)).toEqual([]);
    expect((await getSession(h, id)).loyalty_outcome).toBeNull();

    const other = await awaitingPayment(h, "Table 2", 60);
    for (const call of [
      () => lookupMember("0412345678"),
      () => attachMember(h.staff.actor, other, { memberId }),
      () => attachMember(h.staff.actor, other, { phone: "0499 999 999", name: "Jo" }),
      () => detachMember(h.staff.actor, id),
      () => useReward(h.staff.actor, other, { replaceDiscount: false }),
    ]) {
      expect(await failure(call())).toMatchObject({ status: 409, code: "loyalty_off" });
    }
    expect((await getSession(h, other)).loyalty_member_id).toBeNull();
  });

  it("loyalty switched off with a reward already on a bill: paying it still spends the reward; a plain bill still writes nothing", async () => {
    await h.sql`update public.settings set loyalty_visits = 8, loyalty_reward_cents = 2000`;
    const rewarded = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(rewarded);
    await bank(memberId, 11);
    await useReward(h.staff.actor, rewarded, { replaceDiscount: false });
    const plain = await awaitingPayment(h, "Table 2", 60);
    await attachMember(h.staff.actor, plain, { memberId });

    await h.sql`update public.settings set loyalty_on = false`;
    const out = await payCash(rewarded);
    expect(out).toMatchObject({ kind: "paid", amountCents: 500, loyalty: { outcome: "redeemed", memberName: "Sam", balance: 3, target: 8, rewardName: "Free hour" } });
    expect((await sessionLedger(rewarded)).map((r) => [r.kind, r.delta, r.staff_id])).toEqual([["redeem", -8, h.staff.actor.staffId]]);
    expect((await getSession(h, rewarded)).loyalty_outcome).toBe("redeemed");
    expect(await balance(memberId)).toBe(3);

    const plainOut = await payCash(plain, 110);
    expect(plainOut.kind).toBe("paid");
    expect("loyalty" in plainOut).toBe(false);
    expect(await sessionLedger(plain)).toEqual([]);
    expect((await getSession(h, plain)).loyalty_outcome).toBeNull();
    expect(await balance(memberId)).toBe(3);
    expect((await ledger(memberId)).map((r) => r.kind)).toEqual(["adjust", "redeem"]);

    // Reversed while loyalty is still off: the visits come back, and the reward is a hold again.
    await reverse(rewarded);
    const rows = await sessionLedger(rewarded);
    expect(rows.map((r) => [r.kind, r.delta])).toEqual([
      ["redeem", -8],
      ["reverse", 8],
    ]);
    expect(rows[1]).toMatchObject({ reverses: rows[0].id, approved_by: h.staff.manager.id });
    expect(await getSession(h, rewarded)).toMatchObject({ status: "awaiting_payment", loyalty_outcome: null, loyalty_reward: true });
    expect(await balance(memberId)).toBe(11);
  });

  it("a counter sale, a share of a split bill and a paid bill can't take a member", async () => {
    const { sessionId: counter } = await openCounterSale(h.staff.actor);
    const e1 = await failure(attachMember(h.staff.actor, counter, { phone: "0412345678", name: "Sam" }));
    expect(e1).toMatchObject({ status: 409, message: "A counter sale doesn't earn visits. Rewards are for table bills." });

    const id = await awaitingPayment(h, "Table 1", 60);
    const { partIds } = await splitBill(h.staff.actor, id, { ways: 2 });
    expect(await failure(attachMember(h.staff.actor, partIds[0], { phone: "0412345678", name: "Sam" }))).toMatchObject({ status: 409 });

    const paid = await awaitingPayment(h, "Table 2", 60);
    await payCash(paid);
    expect(await failure(attachMember(h.staff.actor, paid, { phone: "0412345678", name: "Sam" }))).toMatchObject({
      status: 409,
      message: "This bill has been paid, so its member can't change.",
    });
    const [n] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.loyalty_members`;
    expect(n.n).toBe(0);
  });

  it("a bad number or name is a 400 and nothing is made", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    expect(await failure(lookupMember("412 345 678"))).toMatchObject({ status: 400, message: "That isn't an Australian mobile number." });
    expect(await failure(attachMember(h.staff.actor, id, { phone: "02 9999 9999", name: "Sam" }))).toMatchObject({ status: 400 });
    expect(await failure(attachMember(h.staff.actor, id, { phone: "0412345678", name: "   " }))).toMatchObject({ status: 400 });
    expect(await failure(attachMember(h.staff.actor, id, { memberId: "00000000-0000-4000-8000-00000000abcd" }))).toMatchObject({ status: 404 });
    expect((await getSession(h, id)).loyalty_member_id).toBeNull();
  });
});

describe("L3. reversing a paid bill", () => {
  it("writes a reverse row, clears the outcome, and paying again earns the visit again", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await payCash(id, 100);
    const [visit] = await ledger(memberId);

    await reverse(id);
    const rows = await ledger(memberId);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      kind: "reverse",
      delta: -1,
      reverses: visit.id,
      session_id: id,
      staff_id: h.staff.managerActor.staffId,
      approved_by: h.staff.manager.id,
    });
    expect(await getSession(h, id)).toMatchObject({ status: "awaiting_payment", loyalty_outcome: null, loyalty_member_id: memberId });
    expect(await balance(memberId)).toBe(0);

    // Same business day: the reversed visit doesn't count against it.
    expect(await payCash(id, 110)).toMatchObject({ loyalty: { outcome: "visit", balance: 1 } });
    expect((await ledger(memberId)).map((r) => r.kind)).toEqual(["visit", "reverse", "visit"]);

    // Reversed again: only the visit that stands is undone.
    await reverse(id);
    const again = await ledger(memberId);
    expect(again.map((r) => r.kind)).toEqual(["visit", "reverse", "visit", "reverse"]);
    expect(again[3].reverses).toBe(again[2].id);
    expect(await balance(memberId)).toBe(0);
  });
});

describe("L4. rewards", () => {
  it("not ready: says how far along the member is; nothing changes", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 9);
    const e = await failure(useReward(h.staff.actor, id, { replaceDiscount: false }));
    expect(e).toMatchObject({ status: 409, code: "reward_not_ready", message: "Sam has 9 of 10 visits. Not enough for a Free hour yet." });
    expect(await getSession(h, id)).toMatchObject({ discount_kind: null, loyalty_reward: false, total_cents: 2500 });
  });

  it("ready: goes on as an amount discount named after the reward, the bill re-priced; using it twice changes nothing", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    await h.sql`update public.settings set loyalty_reward_cents = 1000`;
    const memberId = await joinSam(id);
    const before = (await getSession(h, id)).checkout_attempt;
    await bank(memberId, 10);
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(1);

    const out = await useReward(h.staff.actor, id, { replaceDiscount: false });
    expect(out).toMatchObject({ rewardOnBill: true, outcome: null, member: { balance: 10, rewardsReady: 0, target: 10 } });
    expect(await getSession(h, id)).toMatchObject({
      discount_id: null,
      discount_name: "Free hour",
      discount_kind: "amount",
      discount_value: 1000,
      discount_cents: 1000,
      discount_by: h.staff.actor.staffId,
      discount_approved_by: null,
      loyalty_reward: true,
      total_cents: 1500,
      checkout_attempt: before + 1,
    });
    await expectBillAddsUp(h, id);
    const [a] = await audits(h, id, "session.use_reward");
    expect(a.after).toMatchObject({ member_id: memberId, discount: { name: "Free hour", kind: "amount", value: 1000 }, total_cents: 1500 });
    // Nothing on the ledger until the bill is paid.
    expect((await ledger(memberId)).map((r) => r.kind)).toEqual(["adjust"]);

    await useReward(h.staff.actor, id, { replaceDiscount: false });
    expect(await audits(h, id, "session.use_reward")).toHaveLength(1);
  });

  it("on a running bill it is worked out when the bill stops", async () => {
    const { sessionId: id } = await startSession(h.staff.actor, h.tableId("Table 1"), T0);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    expect(await getSession(h, id)).toMatchObject({ loyalty_reward: true, discount_cents: 0, total_cents: null });
    await stopSession(h.staff.actor, id, at(90));
    expect(await getSession(h, id)).toMatchObject({ discount_cents: 2500, total_cents: 1250 });
    await expectBillAddsUp(h, id);
  });

  it("a hold on one unpaid bill blocks a second; a balance of 20 covers two", async () => {
    const a = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(a);
    await bank(memberId, 10);
    await useReward(h.staff.actor, a, { replaceDiscount: false });

    const b = await awaitingPayment(h, "Table 2", 60);
    const onB = await attachMember(h.staff.actor, b, { memberId });
    expect(onB.member).toMatchObject({ balance: 10, rewardsReady: 0 });
    const e = await failure(useReward(h.staff.actor, b, { replaceDiscount: false }));
    expect(e).toMatchObject({ status: 409, code: "reward_not_ready", message: "Sam's Free hour is already on another bill." });

    await bank(memberId, 10);
    await expect(useReward(h.staff.actor, b, { replaceDiscount: false })).resolves.toMatchObject({ rewardOnBill: true });
  });

  it("replacing a discount: 409 discount_present with its name, then confirmed", async () => {
    await seedDiscount(h, { id: "D_10", name: "10% staff discount", kind: "percent", value: 1000 });
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await setDiscount(h.staff.actor, null, id, { discountId: "D_10" });

    const e = await failure(useReward(h.staff.actor, id, { replaceDiscount: false }));
    expect(e).toMatchObject({ status: 409, code: "discount_present", detail: { name: "10% staff discount" } });
    expect(await getSession(h, id)).toMatchObject({ discount_id: "D_10", loyalty_reward: false });

    await useReward(h.staff.actor, id, { replaceDiscount: true });
    expect(await getSession(h, id)).toMatchObject({ discount_id: null, discount_name: "Free hour", loyalty_reward: true, total_cents: 0 });
    const [a] = await audits(h, id, "session.use_reward");
    expect(a.before).toMatchObject({ discount: { id: "D_10", name: "10% staff discount" } });
    await expectBillAddsUp(h, id);
  });

  it("paid: a redeem row of −N, no visit, outcome redeemed; the count starts again from what's left", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 12);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    const out = await payCash(id);
    expect(out).toMatchObject({ amountCents: 0, loyalty: { outcome: "redeemed", balance: 2, target: 10, rewardName: "Free hour" } });
    expect((await sessionLedger(id)).map((r) => [r.kind, r.delta, r.staff_id])).toEqual([["redeem", -10, h.staff.actor.staffId]]);
    expect((await getSession(h, id)).loyalty_outcome).toBe("redeemed");
    expect(await lookupMember("0412345678")).toMatchObject({ balance: 2, rewardsReady: 0 });
  });

  it("a reward costs what N is when it's paid, not when it was put on", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await h.sql`update public.settings set loyalty_visits = 8`;
    expect(await payCash(id)).toMatchObject({ loyalty: { outcome: "redeemed", balance: 2, target: 8 } });
  });

  it("removeDiscount and setDiscount both give the reward back", async () => {
    await seedDiscount(h, { id: "D_5", name: "$5 off", kind: "amount", value: 500 });
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);

    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await removeDiscount(h.staff.actor, id);
    expect(await getSession(h, id)).toMatchObject({ loyalty_reward: false, discount_kind: null, total_cents: 2500 });
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(1);

    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await setDiscount(h.staff.actor, null, id, { discountId: "D_5" });
    expect(await getSession(h, id)).toMatchObject({ loyalty_reward: false, discount_id: "D_5", total_cents: 2000 });
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(1);
    // Paid with an ordinary discount: a visit, not a redeem.
    expect(await payCash(id)).toMatchObject({ loyalty: { outcome: "visit", balance: 11 } });
  });

  it("reversing a redeemed bill puts the visits back, and the reward stays on the bill as a hold", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await payCash(id);
    expect(await balance(memberId)).toBe(0);

    await reverse(id);
    const rows = await sessionLedger(id);
    expect(rows.map((r) => [r.kind, r.delta])).toEqual([
      ["redeem", -10],
      ["reverse", 10],
    ]);
    expect(rows[1].reverses).toBe(rows[0].id);
    expect(await getSession(h, id)).toMatchObject({ loyalty_reward: true, discount_name: "Free hour", loyalty_outcome: null });
    expect(await lookupMember("0412345678")).toMatchObject({ balance: 10, rewardsReady: 0 });
  });

  it("follows setDiscount's rules: refused with a live card request", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await chargeCard(h.staff.actor, id);
    const e = await failure(useReward(h.staff.actor, id, { replaceDiscount: false }));
    expect(e).toMatchObject({ status: 409, message: "Cancel the card request on the Terminal before changing the bill." });
    expect((await getSession(h, id)).loyalty_reward).toBe(false);
  });

  it("needs a member on the bill", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    expect(await failure(useReward(h.staff.actor, id, { replaceDiscount: false }))).toMatchObject({
      status: 409,
      message: "Add the member to the bill first.",
    });
  });
});

describe("L5. attaching and detaching", () => {
  it("a new number and name joins once and fills the bill's name; the same number again attaches the same member", async () => {
    const a = await awaitingPayment(h, "Table 1", 60);
    const before = (await getSession(h, a)).checkout_attempt;
    const out = await attachMember(h.staff.actor, a, { phone: "+61 412 345 678", name: "  Sam  " });
    expect(out).toMatchObject({
      rewardOnBill: false,
      outcome: null,
      member: { name: "Sam", phoneMasked: "04xx xxx 678", balance: 0, target: 10, rewardsReady: 0, countedToday: false },
    });
    expect(JSON.stringify(out)).not.toContain("0412345678");
    // The name goes to Square with a card request, so a totalled bill skips an attempt number.
    expect(await getSession(h, a)).toMatchObject({
      loyalty_member_id: out.member.id,
      loyalty_attached_by: h.staff.actor.staffId,
      customer_name: "Sam",
      checkout_attempt: before + 1,
    });

    const b = await awaitingPayment(h, "Table 2", 60);
    await h.sql`update public.sessions set customer_name = 'Birthday' where id = ${b}`;
    const again = await attachMember(h.staff.managerActor, b, { phone: "0412-345-678", name: "Samuel" });
    expect(again.member.id).toBe(out.member.id);
    expect(again.member.name).toBe("Sam");
    // A bill that already has a name keeps it.
    expect(await getSession(h, b)).toMatchObject({ customer_name: "Birthday", loyalty_attached_by: h.staff.managerActor.staffId });
    const members = await h.sql<{ phone: string; name: string; created_by: string }[]>`select phone, name, created_by from public.loyalty_members`;
    expect(members).toEqual([{ phone: "0412345678", name: "Sam", created_by: h.staff.actor.staffId }]);

    const joins = await h.sql<{ entity_id: string }[]>`select entity_id from public.audit_log where action = 'loyalty.join'`;
    expect(joins).toEqual([{ entity_id: out.member.id }]);
    const [att] = await audits(h, a, "session.loyalty_attach");
    expect(att.before).toEqual({ member_id: null });
    expect(att.after).toEqual({ member_id: out.member.id, member_created: true, name_from_member: true });
    // The bill that kept its own name says nothing about names.
    const [attB] = await audits(h, b, "session.loyalty_attach");
    expect(attB.after).toEqual({ member_id: out.member.id });
    // No member's name in the audit log either: it would outlive a removal.
    const [names] = await h.sql<{ text: string }[]>`
      select coalesce(string_agg(row_to_json(a)::text, ' '), '') as text from public.audit_log a
      where a.action in ('session.loyalty_attach', 'loyalty.join')`;
    expect(names.text).not.toMatch(/Sam/);
    // The number is never written to the audit log.
    const [dump] = await h.sql<{ text: string }[]>`select coalesce(string_agg(row_to_json(a)::text, ' '), '') as text from public.audit_log a`;
    expect(dump.text).not.toMatch(/412.?345.?678/);
  });

  it("lookup finds a member by any way of typing the number, masked; an unknown number is null", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    await joinSam(id);
    expect(await lookupMember("0412 345 678")).toMatchObject({ name: "Sam", phoneMasked: "04xx xxx 678" });
    expect(await lookupMember("+61412345678")).toMatchObject({ name: "Sam" });
    expect(await lookupMember("0499 000 000")).toBeNull();
  });

  it("attaching the member already on the bill changes nothing; another member replaces them and gives their reward back", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const sam = await joinSam(id);
    await bank(sam, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });

    await attachMember(h.staff.actor, id, { memberId: sam });
    expect(await audits(h, id, "session.loyalty_attach")).toHaveLength(1);
    expect((await getSession(h, id)).loyalty_reward).toBe(true);

    const jo = await attachMember(h.staff.actor, id, { phone: "0499 111 222", name: "Jo" });
    expect(await getSession(h, id)).toMatchObject({
      loyalty_member_id: jo.member.id,
      loyalty_reward: false,
      discount_kind: null,
      total_cents: 2500,
      customer_name: "Sam",
    });
    await expectBillAddsUp(h, id);
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(1);
    const atts = await audits(h, id, "session.loyalty_attach");
    expect(atts[1].after).toMatchObject({ member_id: jo.member.id, reward_returned: true, total_cents: 2500 });
  });

  it("detach with the reward on a bill awaiting payment takes the discount off and re-prices it", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    const held = await getSession(h, id);
    expect(held).toMatchObject({ total_cents: 0, loyalty_reward: true });

    await detachMember(h.staff.actor, id);
    expect(await getSession(h, id)).toMatchObject({
      loyalty_member_id: null,
      loyalty_attached_by: null,
      loyalty_reward: false,
      discount_kind: null,
      discount_name: null,
      discount_cents: 0,
      total_cents: 2500,
      checkout_attempt: held.checkout_attempt + 1,
    });
    await expectBillAddsUp(h, id);
    const [d] = await audits(h, id, "session.loyalty_detach");
    expect(d.before).toMatchObject({ member_id: memberId, total_cents: 0 });
    expect(d.after).toMatchObject({ member_id: null, reward_returned: true, total_cents: 2500 });
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(1);

    // A second tap changes nothing.
    await detachMember(h.staff.actor, id);
    expect(await audits(h, id, "session.loyalty_detach")).toHaveLength(1);
  });

  it("detach with a reward is refused while a card request is live", async () => {
    // A reward that leaves something to pay, so there is a card request to make.
    await h.sql`update public.settings set loyalty_reward_cents = 1000`;
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await chargeCard(h.staff.actor, id);
    expect(await failure(detachMember(h.staff.actor, id))).toMatchObject({ status: 409 });
    expect(await getSession(h, id)).toMatchObject({ loyalty_member_id: memberId, loyalty_reward: true });
  });

  it("the member stays on a bill that moves table, and on the bill that keeps the table time when it is split", async () => {
    const { sessionId: id } = await startSession(h.staff.actor, h.tableId("Table 1"), T0);
    const memberId = await joinSam(id);
    await transferSession(h.staff.actor, id, h.tableId("Table 4"), at(10));
    await stopSession(h.staff.actor, id, at(60));
    const { partIds } = await splitBill(h.staff.actor, id, { ways: 2 });
    expect((await getSession(h, id)).loyalty_member_id).toBe(memberId);
    expect((await getSession(h, partIds[0])).loyalty_member_id).toBeNull();
  });
});

describe("L6. removing a member", () => {
  it("they disappear from lookup and come off every unpaid bill, their reward with them; their past visits stay", async () => {
    const paid = await awaitingPayment(h, "Table 3", 60);
    const memberId = await joinSam(paid);
    await payCash(paid);
    await bank(memberId, 9);

    const a = await awaitingPayment(h, "Table 1", 60);
    await attachMember(h.staff.actor, a, { memberId });
    await useReward(h.staff.actor, a, { replaceDiscount: false });
    const { sessionId: b } = await startSession(h.staff.actor, h.tableId("Table 2"), T0);
    await attachMember(h.staff.actor, b, { memberId });

    await removeMember(h.staff.managerActor, h.staff.manager, memberId, "Asked to be forgotten");
    expect(await lookupMember("0412345678")).toBeNull();
    const [m] = await h.sql<{ phone: string | null; name: string; removed_by: string; remove_approved_by: string; remove_reason: string }[]>`
      select phone, name, removed_by, remove_approved_by, remove_reason from public.loyalty_members where id = ${memberId}`;
    expect(m).toEqual({
      phone: null,
      name: "Removed",
      removed_by: h.staff.managerActor.staffId,
      remove_approved_by: h.staff.manager.id,
      remove_reason: "Asked to be forgotten",
    });
    expect(await getSession(h, a)).toMatchObject({ loyalty_member_id: null, loyalty_reward: false, discount_kind: null, total_cents: 2500 });
    expect(await getSession(h, b)).toMatchObject({ loyalty_member_id: null });
    await expectBillAddsUp(h, a);
    // The paid bill is history: it keeps its member and its visit.
    expect((await getSession(h, paid)).loyalty_member_id).toBe(memberId);
    expect(await balance(memberId)).toBe(10);
    const [r] = await h.sql<{ approved_by_staff_id: string; reason: string; after: Record<string, unknown> }[]>`
      select approved_by_staff_id, reason, after from public.audit_log where action = 'loyalty.remove'`;
    expect(r).toMatchObject({ approved_by_staff_id: h.staff.manager.id, reason: "Asked to be forgotten" });
    expect(await audits(h, a, "session.loyalty_detach")).toHaveLength(1);

    // The number can join again, as a new member.
    const c = await awaitingPayment(h, "Table 5", 60);
    const fresh = await attachMember(h.staff.actor, c, { phone: "0412345678", name: "Sam" });
    expect(fresh.member.id).not.toBe(memberId);
    expect(fresh.member.balance).toBe(0);
    expect(await failure(removeMember(h.staff.managerActor, h.staff.manager, memberId, "Again"))).toMatchObject({ status: 409 });
  });

  it("if one of their bills can't be changed right now, the 409 names it and nothing changes", async () => {
    const id = await awaitingPayment(h, "Table 6", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await h.sql`update public.settings set loyalty_reward_cents = 1000`;
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await chargeCard(h.staff.actor, id);

    const e = await failure(removeMember(h.staff.managerActor, h.staff.manager, memberId, "Asked to be forgotten"));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/Table 6/);
    const [m] = await h.sql<{ phone: string | null; removed_at: Date | null }[]>`select phone, removed_at from public.loyalty_members where id = ${memberId}`;
    expect(m).toEqual({ phone: "0412345678", removed_at: null });
    expect(await getSession(h, id)).toMatchObject({ loyalty_member_id: memberId, loyalty_reward: true });
  });

  it("a removed member's bill that is reopened and paid again earns nothing new", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await payCash(id);
    await removeMember(h.staff.managerActor, h.staff.manager, memberId, "Asked to be forgotten");
    await reverse(id);
    const out = await payCash(id, 110);
    expect(out.kind).toBe("paid");
    expect("loyalty" in out).toBe(false);
    expect((await ledger(memberId)).map((r) => r.kind)).toEqual(["visit", "reverse"]);
  });

  it("a removed member can't have a new reward put on a reopened bill, however many visits they had", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await payCash(id);
    expect(await balance(memberId)).toBe(11);
    await removeMember(h.staff.managerActor, h.staff.manager, memberId, "Asked to be forgotten");
    await reverse(id);
    expect(await getSession(h, id)).toMatchObject({ status: "awaiting_payment", loyalty_member_id: memberId });

    const e = await failure(useReward(h.staff.actor, id, { replaceDiscount: false }));
    expect(e).toMatchObject({ status: 409, message: "That member has been removed." });
    expect(await getSession(h, id)).toMatchObject({ discount_kind: null, loyalty_reward: false, total_cents: 2500 });
    expect(await audits(h, id, "session.use_reward")).toHaveLength(0);
  });

  it("a reward already on a bill reopened after the member was removed is still spent when it is paid again", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await bank(memberId, 10);
    await useReward(h.staff.actor, id, { replaceDiscount: false });
    await payCash(id);
    await removeMember(h.staff.managerActor, h.staff.manager, memberId, "Asked to be forgotten");
    await reverse(id);
    expect(await balance(memberId)).toBe(10);
    expect(await payCash(id, 110)).toMatchObject({ loyalty: { outcome: "redeemed", memberName: "Removed", balance: 0 } });
    expect((await ledger(memberId)).map((r) => [r.kind, r.delta])).toEqual([
      ["adjust", 10],
      ["redeem", -10],
      ["reverse", 10],
      ["redeem", -10],
    ]);
  });
});

describe("L7. what the screens are sent", () => {
  it("SessionDTO.loyalty on the floor, FloorDTO.loyalty, and MarkPaidOutcome.loyalty", async () => {
    const { sessionId: id } = await startSession(h.staff.actor, h.tableId("Table 1"), T0);
    const { sessionId: plain } = await startSession(h.staff.actor, h.tableId("Table 2"), T0);
    const memberId = await joinSam(id);
    await bank(memberId, 10);

    let floor = await getFloor();
    expect(floor.loyalty).toEqual({ on: true, visits: 10, minMinutes: 60, rewardName: "Free hour", rewardCents: 2500 });
    const dto = floor.sessions.find((s) => s.id === id);
    expect(dto?.loyalty).toEqual({
      member: { id: memberId, name: "Sam", phoneMasked: "04xx xxx 678", balance: 10, target: 10, rewardsReady: 1, countedToday: false },
      rewardOnBill: false,
      outcome: null,
    });
    expect(floor.sessions.find((s) => s.id === plain)?.loyalty).toBeNull();
    expect(JSON.stringify(floor)).not.toContain("0412345678");

    await useReward(h.staff.actor, id, { replaceDiscount: false });
    floor = await getFloor();
    expect(floor.sessions.find((s) => s.id === id)?.loyalty).toMatchObject({ rewardOnBill: true, member: { rewardsReady: 0 } });
  });
});

describe("L8. the ledger is append-only, and loyalty never stops a payment", () => {
  it("UPDATE, DELETE and TRUNCATE on loyalty_events fail, for the app and for the table's owner", async () => {
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await payCash(id);
    for (const stmt of ["update public.loyalty_events set delta = 5", "delete from public.loyalty_events", "truncate public.loyalty_events"]) {
      const app = await h.rawError("timer_app", stmt);
      expect(app.code, stmt).toBe("42501");
      const owner = await h.rawError(null, stmt);
      expect(owner.message, stmt).toMatch(/append-only/);
    }
    // A member is never deleted either.
    expect((await h.rawError(null, "delete from public.loyalty_members")).message).toMatch(/never deleted/);
    expect(await ledger(memberId)).toHaveLength(1);
  });

  it("a ledger that can't be written still lets the bill be paid, and puts loyalty.failed on the audit log", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = await awaitingPayment(h, "Table 1", 60);
    const memberId = await joinSam(id);
    await h.raw(null, `create function public.test_loyalty_boom() returns trigger language plpgsql as $$ begin raise exception 'ledger is broken'; end $$`);
    await h.raw(null, "create trigger test_loyalty_boom before insert on public.loyalty_events for each row execute function public.test_loyalty_boom()");
    try {
      const out = await payCash(id);
      expect(out.kind).toBe("paid");
      expect("loyalty" in out).toBe(false);
      expect(await getSession(h, id)).toMatchObject({ status: "paid", settled_method: "cash", loyalty_outcome: null });
      const failed = await audits(h, id, "loyalty.failed");
      expect(failed).toHaveLength(1);
      expect(failed[0].after).toMatchObject({ member_id: memberId });
      expect(failed[0].reason).toMatch(/ledger is broken/);
      expect(await ledger(memberId)).toEqual([]);
    } finally {
      await h.raw(null, "drop trigger test_loyalty_boom on public.loyalty_events");
      await h.raw(null, "drop function public.test_loyalty_boom()");
    }
  });
});
