import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import {
  T0,
  at,
  audits,
  auditActions,
  awaitingPayment,
  expectBillAddsUp,
  expectFamilyAddsUp,
  getCheckouts,
  getIntervals,
  getItems,
  getSession,
  occupiedTables,
  seedDiscount,
  seedProduct,
} from "./helpers/util";
import { TransitionError } from "@/lib/domain/machine";
import { cashDueCents } from "@/lib/domain/bill";
import { withTx } from "@/lib/server/db";
import { addCompPlayer, createComp, getComp, takeCompFees } from "@/lib/server/comps";
import { adjustMember } from "@/lib/server/loyalty";
import { attachMember, detachMember, lookupMember, removeMember, useReward } from "@/lib/server/loyalty-bills";
import { checkCashHandoff, handlePosReturn, markPaidCheckingPos, startCashHandoff } from "@/lib/server/pos-cash";
import { getDayCloseState } from "@/lib/server/day-close";
import { getFloor, getSessionDetail, getSummary, getUnpaid } from "@/lib/server/queries";
import { printReceipt } from "@/lib/server/receipts";
import { refundSession } from "@/lib/server/refunds";
import { COMBINED_MESSAGE } from "@/lib/server/repo";
import {
  addCustomItem,
  addItem,
  applyWebhookCheckout,
  cancelCheckout,
  chargeCard,
  combineBills,
  continueSession,
  discardCounterSale,
  editTimes,
  markPaid,
  mergeBack,
  openCounterSale,
  pauseSession,
  releaseTable,
  removeDiscount,
  removeItem,
  resendCheckout,
  resumeSession,
  reversePaid,
  setDetails,
  setDiscount,
  splitBill,
  startSession,
  stopSession,
  syncCheckout,
  transferSession,
  uncombineBill,
  voidSession,
} from "@/lib/server/sessions";
import { pushCashRecords, type CashRecordRow } from "@/lib/server/square-cash";
import { heldStock, runStockPass, type StockMoveRow } from "@/lib/server/stock";

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
});
afterAll(async () => {
  await h?.close();
});

/** Products and discounts every test starts with. */
async function seed(): Promise<void> {
  await seedProduct(h, { id: "VAR_COKE", name: "Coke", priceCents: 450 });
  await seedProduct(h, { id: "VAR_CHIPS", name: "Chips", priceCents: 600 });
  await seedProduct(h, { id: "VAR_WATER", name: "Water", priceCents: 300, taxed: false });
  await seedDiscount(h, { id: "D_10", name: "Members 10%", kind: "percent", value: 1000 });
  await seedDiscount(h, { id: "D_125", name: "Staff 12.5%", kind: "percent", value: 1250 });
  await seedDiscount(h, { id: "D_ALL", name: "On the house", kind: "percent", value: 10000 });
}
/** A clean floor (and fresh staff rows: read `h.staff` after it). */
async function fresh(): Promise<void> {
  await h.reset();
  await seed();
}
beforeEach(async () => {
  await h.reset();
  vi.restoreAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await seed();
});

const LIVE = /Cancel the card request on the Terminal before changing the bill/;
const local = (iso: string) => new Date(`${iso}+11:00`);
const PREFIX = "square-commerce-v1://payment/create?data=";
const linkData = (url: string) => JSON.parse(decodeURIComponent(url.slice(PREFIX.length))) as { state: string; notes: string };
const okCallback = (state: string, transactionId: string) =>
  JSON.stringify({ status: "ok", client_transaction_id: "client-1", transaction_id: transactionId, state });
const records = (sessionId: string) =>
  h.sql<CashRecordRow[]>`select * from public.square_cash_records where session_id = ${sessionId} order by seq`;
const webhookPaid = (checkoutId: string, sessionId: string, amountCents: number) =>
  withTx((tx) => applyWebhookCheckout(tx, { id: checkoutId, status: "COMPLETED", referenceId: sessionId, cancelReason: null, amountCents }));
const totalOf = async (id: string) => (await getSession(h, id)).total_cents ?? 0;
const combine = (target: string, source: string) => combineBills(h.staff.actor, target, source);
const uncombine = (source: string) => uncombineBill(h.staff.actor, source);
const payCash = (id: string, minutes = 100) => markPaid(h.staff.actor, id, "cash", { cardConfirmed: false }, at(minutes));
const payCard = (id: string, minutes = 100) => markPaid(h.staff.actor, id, "card", { cardConfirmed: true }, at(minutes));
const reverse = (id: string) => reversePaid(h.staff.managerActor, h.staff.manager, id, "Wrong bill");
const conflicts = (p: Promise<unknown>, message: string | RegExp) => expect(p).rejects.toMatchObject({ status: 409, message });
const refusedAsCombined = (p: Promise<unknown>) => conflicts(p, COMBINED_MESSAGE);

/** What a discount takes off a base, worked out here and not by the server: percentages are basis points, rounded half up. */
function discountOn(kind: "percent" | "amount" | null, value: number | null, base: number): number {
  if (!kind || !value || base <= 0) return 0;
  return kind === "amount" ? Math.min(value, base) : Math.min(base, Math.floor((base * value + 5000) / 10000));
}
/** The discount a bill carries, on this base (its own table time and items, plus what is combined on it). */
async function discountFor(id: string, base: number): Promise<number> {
  const s = await getSession(h, id);
  return discountOn(s.discount_kind, s.discount_value, base);
}

/** A row as stored, less what changes on every write (and whatever else the caller doesn't compare). */
type Snap = Record<string, unknown>;
async function snap(id: string, ...drop: string[]): Promise<Snap> {
  const s: Snap = { ...(await getSession(h, id)) };
  for (const k of ["updated_at", ...drop]) delete s[k];
  return s;
}

interface TableBill {
  table: string;
  minutes: number;
  start?: Date;
  coke?: number;
  water?: number;
  /** A catalogue percentage, or a typed-in amount off (in cents). */
  discount?: "D_10" | "D_125" | number;
  customer?: string;
}
/** A table's bill, stopped and waiting for payment. */
async function tableBill(m: TableBill): Promise<string> {
  const { actor, managerActor, manager } = h.staff;
  const start = m.start ?? at(0);
  const { sessionId } = await startSession(actor, h.tableId(m.table), start, m.customer ? { customerName: m.customer } : {});
  if (m.coke) await addItem(actor, sessionId, "VAR_COKE", m.coke);
  if (m.water) await addItem(actor, sessionId, "VAR_WATER", m.water);
  if (typeof m.discount === "string") await setDiscount(actor, null, sessionId, { discountId: m.discount });
  if (typeof m.discount === "number") {
    await setDiscount(managerActor, manager, sessionId, { custom: { name: "Mates", kind: "amount", value: m.discount } });
  }
  await stopSession(actor, sessionId, new Date(start.getTime() + m.minutes * 60_000));
  await expectBillAddsUp(h, sessionId);
  return sessionId;
}

interface CounterBill {
  chips?: number;
  water?: number;
  custom?: number;
  discount?: "D_10" | "D_125" | number;
  opened?: Date;
}
/** A counter sale with what is asked for on it. */
async function counterBill(m: CounterBill): Promise<string> {
  const { actor, managerActor, manager } = h.staff;
  const { sessionId } = await openCounterSale(actor, m.opened ?? at(1));
  if (m.chips) await addItem(actor, sessionId, "VAR_CHIPS", m.chips);
  if (m.water) await addItem(actor, sessionId, "VAR_WATER", m.water);
  if (m.custom) await addCustomItem(actor, sessionId, "Chalk", m.custom);
  if (typeof m.discount === "string") await setDiscount(actor, null, sessionId, { discountId: m.discount });
  if (typeof m.discount === "number") {
    await setDiscount(managerActor, manager, sessionId, { custom: { name: "Mates", kind: "amount", value: m.discount } });
  }
  await expectBillAddsUp(h, sessionId);
  return sessionId;
}

/** A counter sale with one custom charge on it: the quickest way to a bill of an exact amount. */
async function billOf(cents: number): Promise<string> {
  const { sessionId } = await openCounterSale(h.staff.actor, at(1));
  let left = cents;
  while (left > 0) {
    const line = Math.min(left, 200_000);
    await addCustomItem(h.staff.actor, sessionId, "Thing", line);
    left -= line;
  }
  return sessionId;
}

async function ageHandoffs(ago: string): Promise<void> {
  await h.raw(null, `alter table public.audit_log disable trigger audit_log_no_update`);
  try {
    await h.raw(null, `update public.audit_log set at = now() - interval '${ago}' where action = 'cash.handoff_started'`);
  } finally {
    await h.raw(null, `alter table public.audit_log enable trigger audit_log_no_update`);
  }
}

/** Every bill in `sourceIds` is paid with `targetId`, the way the target was paid. */
async function expectPaidWith(targetId: string, sourceIds: string[]): Promise<void> {
  const t = await getSession(h, targetId);
  expect(t.status).toBe("paid");
  for (const id of sourceIds) {
    const s = await getSession(h, id);
    expect(s, `bill ${id.slice(0, 8)}`).toMatchObject({
      status: "paid",
      combined_into: targetId,
      settled_method: t.settled_method,
      settled_via: t.settled_via,
      settled_by: t.settled_by,
      settled_cents: 0,
      current_table_id: null,
    });
    expect(s.settled_at).toEqual(t.settled_at);
    const row = (await audits(h, id, "session.paid_combined")).at(-1);
    expect(row?.after).toMatchObject({
      status: "paid",
      paid_on: targetId,
      settled_method: t.settled_method,
      settled_via: t.settled_via,
      settled_cents: 0,
      total_cents: s.total_cents,
    });
    expect(await audits(h, id, "session.mark_paid")).toHaveLength(0);
    expect(await records(id)).toHaveLength(0);
    expect(await getCheckouts(h, id)).toHaveLength(0);
    await expectBillAddsUp(h, id);
  }
  await expectBillAddsUp(h, targetId);
}

/** Every bill in `sourceIds` is waiting on `targetId` again, as before it was paid. */
async function expectCombinedAgain(targetId: string, sourceIds: string[]): Promise<void> {
  for (const id of sourceIds) {
    expect(await getSession(h, id), `bill ${id.slice(0, 8)}`).toMatchObject({
      status: "combined",
      combined_into: targetId,
      settled_method: null,
      settled_via: null,
      settled_by: null,
      settled_at: null,
      settled_cents: null,
      current_table_id: null,
    });
    await expectBillAddsUp(h, id);
  }
  await expectBillAddsUp(h, targetId);
}

// ---------------------------------------------------------------------------
// C1. Putting a bill on another
// ---------------------------------------------------------------------------

describe("C1. putting a bill on another", () => {
  it("a table's bill goes on a table's bill: it leaves its table, its own figures are untouched, and the other bill takes its total", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60, coke: 1, discount: "D_10" }); // 2950 − 295 = 2655
    const source = await tableBill({ table: "Table 2", minutes: 85, coke: 2, water: 1, discount: "D_125" }); // 3542 + 1200 = 4742 − 593
    expect(await totalOf(target)).toBe(2655);
    expect(await totalOf(source)).toBe(4149);
    const targetBefore = await snap(target, "checkout_attempt", "discount_cents");
    const sourceBefore = await snap(source, "current_table_id");
    const sourceItems = await getItems(h, source);
    const sourceIntervals = await getIntervals(h, source);
    expect((await getSession(h, source)).current_table_id).toBe(h.tableId("Table 2"));
    expect(await occupiedTables(h)).toEqual(["Table 1", "Table 2"]);

    await combine(target, source);

    // The bill that was put on: its own times, items, discount and total are all still there.
    expect(await snap(source, "current_table_id")).toEqual({ ...sourceBefore, status: "combined", combined_into: target });
    expect((await getSession(h, source)).current_table_id).toBeNull();
    expect(await getItems(h, source)).toEqual(sourceItems);
    expect(await getIntervals(h, source)).toEqual(sourceIntervals);
    expect(await getCheckouts(h, source)).toHaveLength(0);
    // The bill it is on: what the other brought. It keeps its table, and its 10% now comes off the whole:
    // 10% of 2950 + 4149 = 7099 is $7.10 (not $2.95 and then the other bill's $41.49 as it stood).
    expect(await snap(target, "checkout_attempt", "discount_cents")).toEqual({ ...targetBefore, combined_cents: 4149, total_cents: 7099 - 710 });
    expect((await getSession(h, target)).checkout_attempt).toBe(1);
    expect(await occupiedTables(h)).toEqual(["Table 1"]);
    expect(await expectBillAddsUp(h, target)).toMatchObject({ tableCents: 2500, itemsCents: 450, discountCents: 710, splitOffCents: 0, combinedCents: 4149, totalCents: 6389 });
    await expectBillAddsUp(h, source);

    const [onTarget] = await audits(h, target, "session.combine");
    expect(onTarget.actor_staff_id).toBe(actor.staffId);
    expect(onTarget.before).toMatchObject({ total_cents: 2655, discount_cents: 295 });
    expect(onTarget.after).toMatchObject({ bill_id: source, label: "Table 2", amount_cents: 4149, combined_cents: 4149, discount_cents: 710, total_cents: 6389 });
    const [onSource] = await audits(h, source, "session.combined");
    expect(onSource.actor_staff_id).toBe(actor.staffId);
    expect(onSource.before).toMatchObject({ status: "awaiting_payment" });
    expect(onSource.after).toMatchObject({ status: "combined", combined_into: target, onto: "Table 1", total_cents: 4149, current_table_id: null });
    expect(await auditActions(h, target)).not.toContain("session.repriced");
    expect(await auditActions(h, source)).not.toContain("session.repriced");
  });

  it("every kind of bill can go on a table's bill or a counter sale; only a part can't take one", async () => {
    const { actor } = h.staff;
    const table = await tableBill({ table: "Table 1", minutes: 60 }); // 2500
    const counter = await counterBill({ chips: 1, custom: 252 }); // 852
    const other = await tableBill({ table: "Table 2", minutes: 60 }); // 2500
    const sale = await counterBill({ custom: 400 }); // 400
    const split = await tableBill({ table: "Table 3", minutes: 60 }); // 2500
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(61))).partIds; // 1250 + 1250

    await combine(table, counter); // a counter sale on a table's bill
    await combine(sale, other); // a table's bill on a counter sale
    await combine(table, part); // a share of a split bill on a table's bill

    expect(await getSession(h, counter)).toMatchObject({ status: "combined", combined_into: table, kind: "counter" });
    expect(await getSession(h, other)).toMatchObject({ status: "combined", combined_into: sale, kind: "table", current_table_id: null });
    expect(await getSession(h, part)).toMatchObject({ status: "combined", combined_into: table, kind: "part", split_of: split, total_cents: 1250 });
    expect(await getSession(h, table)).toMatchObject({ combined_cents: 852 + 1250, total_cents: 2500 + 852 + 1250 });
    expect(await getSession(h, sale)).toMatchObject({ combined_cents: 2500, total_cents: 2900 });
    await expectBillAddsUp(h, table);
    await expectBillAddsUp(h, sale);
    await expectFamilyAddsUp(h, split);
    // The bill the share came from is not touched by the share going on another bill.
    expect(await getSession(h, split)).toMatchObject({ status: "awaiting_payment", total_cents: 1250, split_off_cents: 1250 });

    // Counter sale on counter sale.
    const a = await counterBill({ custom: 700 });
    const b = await counterBill({ custom: 300 });
    await combine(a, b);
    expect(await getSession(h, a)).toMatchObject({ combined_cents: 300, total_cents: 1000 });
  });

  it("a bill that was split goes on another bill for what is left on it; its parts stay where they are", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 2, discount: "D_10" }); // 3400 − 340 = 3060
    const [part] = (await splitBill(actor, source, { ways: 3 }, at(61))).partIds; // 1020 each, bill keeps 1020
    await combine(target, source);
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 1020, total_cents: 3520 });
    expect(await getSession(h, part)).toMatchObject({ status: "awaiting_payment", total_cents: 1020 });
    await expectFamilyAddsUp(h, source);
    await expectBillAddsUp(h, target);
    expect((await getUnpaid()).sessions.map((s) => s.id).sort()).toEqual([target, ...(await h.sql<{ id: string }[]>`select id from public.sessions where split_of = ${source}`).map((r) => r.id)].sort());
  });

  it("the bill and the bill put on it add up to the whole, to the cent; a discount on the bill that stays comes off the whole", async () => {
    const sources: [string, () => Promise<string>][] = [
      ["a table's bill with no discount", () => tableBill({ table: "Table 2", minutes: 85 })],
      ["a table's bill with 10% off, Coke and GST-free water", () => tableBill({ table: "Table 2", minutes: 60, coke: 2, water: 1, discount: "D_10" })],
      ["a counter sale with $5.00 off", () => counterBill({ chips: 1, custom: 252, discount: 500 })],
      ["a table's bill with 12.5% off and nothing but water", () => tableBill({ table: "Table 2", minutes: 45, water: 2, discount: "D_125" })],
    ];
    const targets: [string, () => Promise<string>][] = [
      ["a plain table's bill", () => tableBill({ table: "Table 1", minutes: 60 })],
      ["a table's bill with a Coke and 10% off", () => tableBill({ table: "Table 1", minutes: 60, coke: 1, discount: "D_10" })],
      ["a table's bill with water and $7.00 off", () => tableBill({ table: "Table 1", minutes: 90, water: 1, discount: 700 })],
      ["a counter sale with chips and 12.5% off", () => counterBill({ chips: 1, discount: "D_125" })],
    ];
    let n = 0;
    for (const [sourceName, makeSource] of sources) {
      for (const [targetName, makeTarget] of targets) {
        await fresh();
        const tag = `${sourceName} on ${targetName}`;
        const target = await makeTarget();
        const source = await makeSource();
        const targetBefore = await snap(target, "checkout_attempt");
        const sourceBefore = await snap(source, "current_table_id");
        const attemptBefore = (await getSession(h, target)).checkout_attempt;
        const tTotal = await totalOf(target);
        const sTotal = await totalOf(source);
        const own = await expectBillAddsUp(h, target);
        const ownBase = own.tableCents + own.itemsCents;
        expect(sTotal, tag).toBeGreaterThan(0);

        await combine(target, source);
        const after = await getSession(h, target);
        // One discount off the whole: the bill's own lines and what the other bill brought.
        const discount = await discountFor(target, ownBase + sTotal);
        expect(after.discount_cents, tag).toBe(discount);
        expect(after.total_cents, tag).toBe(ownBase + sTotal - discount);
        // Without a discount, the total after is the total before plus the other bill's total.
        if (own.discountCents === 0) expect(after.total_cents, tag).toBe(tTotal + sTotal);
        // With one, what was taken off and what is left still add up to what the two came to.
        expect((after.total_cents ?? 0) + after.discount_cents, tag).toBe(tTotal + own.discountCents + sTotal);
        expect(after.combined_cents, tag).toBe(sTotal);
        expect(await snap(target, "checkout_attempt"), tag).toEqual({ ...targetBefore, combined_cents: sTotal, discount_cents: discount, total_cents: ownBase + sTotal - discount });
        expect(await snap(source, "current_table_id"), tag).toEqual({ ...sourceBefore, status: "combined", combined_into: target });
        await expectBillAddsUp(h, target);
        await expectBillAddsUp(h, source);

        // And taking it off again puts both back exactly as they were.
        await uncombine(source);
        expect(await snap(target, "checkout_attempt"), tag).toEqual(targetBefore);
        expect(await snap(source, "current_table_id"), tag).toEqual(sourceBefore);
        expect((await getSession(h, target)).checkout_attempt, tag).toBe(attemptBefore + 2);
        expect(await getSession(h, source)).toMatchObject({ current_table_id: null, status: "awaiting_payment", combined_into: null });
        await expectBillAddsUp(h, target);
        await expectBillAddsUp(h, source);
        n++;
      }
    }
    expect(n).toBe(16);
  });

  it("a discount on the bill that stays comes off the whole of it, bills put on it included; the bill put on arrives already worked out", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 }); // 2500
    const source = await tableBill({ table: "Table 2", minutes: 60, discount: "D_10" }); // 2250
    const sourceRow = await snap(source, "current_table_id", "status", "combined_into");
    await combine(target, source);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 0, total_cents: 4750 });

    // 10% of 2500 + 2250 = 4750 is $4.75; the other bill's own $2.50 off is not undone.
    await setDiscount(actor, null, target, { discountId: "D_10" });
    expect(await getSession(h, target)).toMatchObject({ discount_id: "D_10", discount_cents: 475, combined_cents: 2250, total_cents: 4275 });
    await expectBillAddsUp(h, target);
    // An item on the target moves the discount by 10% of it.
    const coke = (await addItem(actor, target, "VAR_COKE", 2)).itemId; // + 900
    expect(await getSession(h, target)).toMatchObject({ items_cents: 900, discount_cents: 565, total_cents: 5650 - 565 });
    await expectBillAddsUp(h, target);
    await removeItem(actor, target, coke);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 475, total_cents: 4275 });
    // Taking the discount off is the plain sum again.
    await removeDiscount(actor, target);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 0, total_cents: 4750 });
    await expectBillAddsUp(h, target);
    // The bill that was put on is the same through all of it.
    expect({ ...(await snap(source, "current_table_id", "status", "combined_into")) }).toEqual(sourceRow);
    expect(await getSession(h, source)).toMatchObject({ discount_cents: 250, total_cents: 2250, status: "combined" });
  });

  it("10% on a $25 bill and another $25 bill put on it: $5.00 off the $50.00, so $45.00, not $47.50; the same either order round", async () => {
    const { actor } = h.staff;
    // The discount first, then the bill.
    const a = await tableBill({ table: "Table 1", minutes: 60, discount: "D_10" });
    const b = await tableBill({ table: "Table 2", minutes: 60 });
    expect(await totalOf(a)).toBe(2250);
    await combine(a, b);
    expect(await getSession(h, a)).toMatchObject({ discount_cents: 500, combined_cents: 2500, total_cents: 4500 });
    await expectBillAddsUp(h, a);

    // The bill first, then the discount.
    const c = await tableBill({ table: "Table 3", minutes: 60 });
    const d = await tableBill({ table: "Table 4", minutes: 60 });
    await combine(c, d);
    expect(await getSession(h, c)).toMatchObject({ discount_cents: 0, total_cents: 5000 });
    await setDiscount(actor, null, c, { discountId: "D_10" });
    expect(await getSession(h, c)).toMatchObject({ discount_cents: 500, combined_cents: 2500, total_cents: 4500 });
    await expectBillAddsUp(h, c);
    // Taking the bill off puts the bill back to what it was alone, and the discount with it.
    await uncombine(d);
    expect(await getSession(h, c)).toMatchObject({ discount_cents: 250, combined_cents: 0, total_cents: 2250 });
    await expectBillAddsUp(h, c);
  });

  it("a percentage that doesn't divide evenly is rounded once, on the whole, half up", async () => {
    const { actor } = h.staff;
    // 12.5% of 2500 + 3542 = 6042 is 755.25: $7.55 off. Taken bill by bill it would be 313 + 443 = 756.
    const a = await tableBill({ table: "Table 1", minutes: 60, discount: "D_125" });
    const b = await tableBill({ table: "Table 2", minutes: 85 });
    expect(await getSession(h, a)).toMatchObject({ discount_cents: 313 });
    await combine(a, b);
    expect(await getSession(h, a)).toMatchObject({ discount_cents: 755, total_cents: 6042 - 755 });
    await expectBillAddsUp(h, a);

    // 10% of 2500 + 255 = 2755 is exactly 275.5: half goes up to $2.76.
    const c = await tableBill({ table: "Table 3", minutes: 60, discount: "D_10" });
    const d = await counterBill({ custom: 255 });
    await combine(c, d);
    expect(await getSession(h, c)).toMatchObject({ discount_cents: 276, total_cents: 2755 - 276 });
    await expectBillAddsUp(h, c);

    // 12.5% of 1 + 2500 = 2501 is 312.625: rounds up to 313, and 12.5% of 2500 + 3 is 312.875 → 313.
    const e = await counterBill({ custom: 2500 });
    await setDiscount(actor, null, e, { discountId: "D_125" });
    const f = await counterBill({ custom: 1 });
    await combine(e, f);
    expect(await getSession(h, e)).toMatchObject({ discount_cents: 313, total_cents: 2501 - 313 });
    await expectBillAddsUp(h, e);
  });

  it("an amount off bigger than the bill's own lines takes its full value once a bill is on it, and is capped again when the bill comes off", async () => {
    const { managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 }); // 2500
    const source = await tableBill({ table: "Table 2", minutes: 60 }); // 2500
    await setDiscount(managerActor, manager, target, { custom: { name: "Mates", kind: "amount", value: 3000 } });
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 2500, total_cents: 0 });

    await combine(target, source);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 3000, combined_cents: 2500, total_cents: 2000 });
    await expectBillAddsUp(h, target);
    const [row] = await audits(h, target, "session.combine");
    expect(row.before).toMatchObject({ discount_cents: 2500, total_cents: 0 });
    expect(row.after).toMatchObject({ discount_cents: 3000, total_cents: 2000 });

    await uncombine(source);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 2500, combined_cents: 0, total_cents: 0 });
    await expectBillAddsUp(h, target);
    const [off] = await audits(h, target, "session.uncombine");
    expect(off.before).toMatchObject({ discount_cents: 3000, total_cents: 2000 });
    expect(off.after).toMatchObject({ discount_cents: 2500, total_cents: 0 });
    // Bigger than the whole is capped at the whole.
    await combine(target, source);
    await setDiscount(managerActor, manager, target, { custom: { name: "Mates", kind: "amount", value: 200_000 } });
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 5000, total_cents: 0 });
    await expectBillAddsUp(h, target);
  });

  it("a bill discounted 100% makes the whole of it nothing to pay, and closing it pays the bills on it with it", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    await setDiscount(actor, null, target, { discountId: "D_ALL" });
    expect(await totalOf(target)).toBe(0);
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 1 }); // 2950
    await combine(target, source);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 5450, combined_cents: 2950, total_cents: 0 });
    await expectBillAddsUp(h, target);

    expect(await payCash(target)).toMatchObject({ kind: "paid", amountCents: 0 });
    const [paid] = await audits(h, target, "session.mark_paid");
    expect(paid.after).toMatchObject({ nothing_to_pay: true, settled_cents: 0 });
    expect(await records(target)).toHaveLength(0);
    await expectPaidWith(target, [source]);
    // The bill put on keeps its own figures: it was worth $29.50 on its own.
    expect(await getSession(h, source)).toMatchObject({ total_cents: 2950, settled_cents: 0 });
  });

  it("several bills on one: each one added or taken off works the discount out again on the new whole, in any order", async () => {
    // 60 minutes + a Coke, 10% off: its own lines are 2950.
    const lines = 2950;
    const runOne = async (tables: [string, string, string], addOrder: number[], takeOrder: number[]) => {
      const target = await tableBill({ table: tables[0], minutes: 60, coke: 1, discount: "D_10" });
      const before = await snap(target, "checkout_attempt");
      const bills = [
        await tableBill({ table: tables[1], minutes: 85, discount: "D_125" }), // 3099
        await counterBill({ chips: 2, water: 1 }), // 1500
        await tableBill({ table: tables[2], minutes: 30, coke: 1 }), // 1700
      ];
      const amounts = [3099, 1500, 1700];
      for (const [i, id] of bills.entries()) expect(await totalOf(id)).toBe(amounts[i]);
      let brought = 0;
      const expectWhole = async (tag: string) => {
        const t = await getSession(h, target);
        const discount = discountOn("percent", 1000, lines + brought);
        expect(t, tag).toMatchObject({ combined_cents: brought, discount_cents: discount, total_cents: lines + brought - discount });
        await expectBillAddsUp(h, target);
      };
      for (const i of addOrder) {
        await combine(target, bills[i]);
        brought += amounts[i];
        await expectWhole(`added ${i}`);
      }
      expect((await getSession(h, target)).checkout_attempt).toBe(3);
      const whole = await getSession(h, target);
      for (const i of takeOrder) {
        await uncombine(bills[i]);
        brought -= amounts[i];
        await expectWhole(`took off ${i}`);
        await expectBillAddsUp(h, bills[i]);
        expect((await getSession(h, bills[i])).total_cents).toBe(amounts[i]);
      }
      expect(await snap(target, "checkout_attempt")).toEqual(before);
      expect((await getSession(h, target)).checkout_attempt).toBe(6);
      return whole;
    };
    // Together: 2950 + 6299 = 9249; 10% is 924.9, so $9.25 off.
    const one = await runOne(["Table 1", "Table 2", "Table 3"], [0, 1, 2], [1, 2, 0]);
    expect(one).toMatchObject({ discount_cents: 925, total_cents: 9249 - 925 });
    const two = await runOne(["Table 4", "Table 5", "Table 6"], [2, 0, 1], [0, 2, 1]);
    // What it comes to doesn't depend on the order they went on in.
    expect({ d: two.discount_cents, t: two.total_cents }).toEqual({ d: one.discount_cents, t: one.total_cents });
  });

  it("an item added or taken off the bill, and a manager's change of times, work the discount out again on the whole", async () => {
    const { actor, managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60, discount: "D_10" }); // 2500, 10%
    const source = await tableBill({ table: "Table 2", minutes: 60 }); // 2500
    await combine(target, source);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 500, total_cents: 4500 });

    const coke = (await addItem(actor, target, "VAR_COKE", 2)).itemId; // 5900 → 590
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 590, total_cents: 5310 });
    await expectBillAddsUp(h, target);
    await removeItem(actor, target, coke);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 500, total_cents: 4500 });
    await addCustomItem(actor, target, "Chalk", 255); // 5255 → 525.5 → 526
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 526, total_cents: 5255 - 526 });
    const [chalk] = (await getItems(h, target)).filter((i) => !i.removed_at);
    await removeItem(actor, target, chalk.id);

    // 45 minutes is $18.75: 1875 + 2500 = 4375, 10% is 437.5 → $4.38.
    const [iv] = await getIntervals(h, target);
    const edited = await editTimes(managerActor, manager, target, "Timer left running", [{ id: iv.id, startedAt: at(0), endedAt: at(45) }], at(120));
    expect(edited.totalCents).toBe(4375 - 438);
    expect(await getSession(h, target)).toMatchObject({ billed_minutes: 45, discount_cents: 438, total_cents: 4375 - 438 });
    await expectBillAddsUp(h, target);
    expect(await getSession(h, source)).toMatchObject({ total_cents: 2500, status: "combined" });
  });

  it("a bill with its own discount on a bill with one: the target's takes its share of what the other came to after its own", async () => {
    const target = await tableBill({ table: "Table 1", minutes: 60, discount: "D_10" }); // 2250
    const source = await tableBill({ table: "Table 2", minutes: 85, discount: "D_125" }); // 3542 − 443 = 3099
    const sourceBefore = await snap(source, "current_table_id");
    await combine(target, source);
    // 10% of 2500 + 3099 = 5599 is 559.9: $5.60 off.
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 560, combined_cents: 3099, total_cents: 5599 - 560 });
    await expectBillAddsUp(h, target);
    // The other bill's row is exactly as it was.
    expect(await snap(source, "current_table_id")).toEqual({ ...sourceBefore, status: "combined", combined_into: target });
    expect(await getSession(h, source)).toMatchObject({ discount_id: "D_125", discount_cents: 443, total_cents: 3099 });
    await uncombine(source);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 250, total_cents: 2250 });
    expect(await snap(source, "current_table_id")).toEqual(sourceBefore);
  });

  it("a bill split after others were put on it shares out the discounted whole", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60, discount: "D_10" });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await combine(target, source); // 5000 − 500 = 4500
    const { partIds } = await splitBill(actor, target, { ways: 3 }, at(61));
    expect(partIds).toHaveLength(2);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 500, combined_cents: 2500, split_off_cents: 3000, total_cents: 1500 });
    for (const p of partIds) expect(await getSession(h, p)).toMatchObject({ kind: "part", total_cents: 1500 });
    const family = await expectFamilyAddsUp(h, target);
    expect(family.parent).toMatchObject({ discountCents: 500, combinedCents: 2500, splitOffCents: 3000, totalCents: 1500 });
    // What is owed across the bill and its parts is what the whole came to.
    expect(1500 + 1500 + 1500).toBe(4500);

    // The bill can't come off now: the 10% would shrink to $2.50 and leave less than was split off.
    await conflicts(uncombine(source), /less on this bill than has been split off/);
    expect(await getSession(h, source)).toMatchObject({ status: "combined" });
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 500, total_cents: 1500 });
  });

  it("a bill with more split off it than its own lines hold can be voided, and the bills on it are written off with it; with room, they come off first", async () => {
    const { actor, managerActor, manager } = h.staff;
    const roomy = await tableBill({ table: "Table 1", minutes: 60, discount: "D_10" });
    const one = await tableBill({ table: "Table 2", minutes: 60 });
    await combine(roomy, one);
    await conflicts(voidSession(managerActor, manager, roomy, "Walked out", at(70)), /Take them off first/);

    const tight = await tableBill({ table: "Table 3", minutes: 60, discount: "D_10" }); // own lines worth 2250
    const two = await tableBill({ table: "Table 4", minutes: 60 });
    await combine(tight, two); // 5000 − 500 = 4500
    await splitBill(actor, tight, { amountCents: 3000 }, at(61)); // more than the 2250 its own lines are worth
    expect(await totalOf(tight)).toBe(1500);
    expect(await voidSession(managerActor, manager, tight, "Walked out", at(70))).toEqual({ kind: "voided" });
    expect(await getSession(h, tight)).toMatchObject({ status: "void" });
    expect(await getSession(h, two)).toMatchObject({ status: "void", combined_into: tight, void_reason: "Walked out" });
    expect((await audits(h, two, "session.void_combined")).length).toBe(1);
  });

  it("a bill taken off one can go on another, and can then take bills of its own", async () => {
    const one = await tableBill({ table: "Table 1", minutes: 60 });
    const two = await tableBill({ table: "Table 2", minutes: 60 });
    const bill = await tableBill({ table: "Table 3", minutes: 60, coke: 1 }); // 2950
    await combine(one, bill);
    await uncombine(bill);
    await combine(two, bill);
    expect(await getSession(h, bill)).toMatchObject({ status: "combined", combined_into: two });
    expect(await getSession(h, one)).toMatchObject({ combined_cents: 0, total_cents: 2500 });
    expect(await getSession(h, two)).toMatchObject({ combined_cents: 2950, total_cents: 5450 });
    await uncombine(bill);

    const extra = await counterBill({ custom: 1000 });
    await combine(bill, extra);
    expect(await getSession(h, bill)).toMatchObject({ status: "awaiting_payment", combined_cents: 1000, total_cents: 3950 });
    await expectBillAddsUp(h, bill);
  });

  it("the new amount goes to Square under keys it has never seen, putting a bill on and taking it off", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await chargeCard(actor, target); // attempt 1, $25.00
    await cancelCheckout(actor, target);
    await combine(target, source); // attempt 2 skipped
    const out = await chargeCard(actor, target);
    expect(out).toMatchObject({ kind: "sent", amountCents: 5000 });
    expect(h.gateway.orders.at(-1)?.idempotencyKey).toBe(`${target}-o3`);
    expect(h.gateway.creates.at(-1)).toMatchObject({ idempotencyKey: `${target}-a3i`, amountCents: 5000 });
    await cancelCheckout(actor, target);
    await uncombine(source); // attempt 4 skipped
    expect(await chargeCard(actor, target)).toMatchObject({ kind: "sent", amountCents: 2500 });
    expect(h.gateway.creates.at(-1)).toMatchObject({ idempotencyKey: `${target}-a5i`, amountCents: 2500 });
    expect(await auditActions(h, target)).not.toContain("checkout.key_conflict");
  });
});

// ---------------------------------------------------------------------------
// C2. What can't be combined
// ---------------------------------------------------------------------------

describe("C2. refusing to combine", () => {
  /** Nothing about either bill changed. */
  async function expectUntouched(ids: string[], run: () => Promise<unknown>): Promise<void> {
    const before = await Promise.all(ids.map((id) => snap(id)));
    await run();
    expect(await Promise.all(ids.map((id) => snap(id)))).toEqual(before);
  }

  it("the same bill twice is a bad request, whatever the capitals; a bill that doesn't exist is not found", async () => {
    const { actor } = h.staff;
    const id = await tableBill({ table: "Table 1", minutes: 60 });
    await expect(combineBills(actor, id, id)).rejects.toMatchObject({ status: 400, message: "Pick a different bill to put on this one." });
    await expect(combineBills(actor, id, id.toUpperCase())).rejects.toMatchObject({ status: 400 });
    await expect(combineBills(actor, id, "nope")).rejects.toMatchObject({ status: 404 });
    await expect(combineBills(actor, "nope", id)).rejects.toMatchObject({ status: 404 });
    await expect(combineBills(actor, id, "00000000-0000-4000-8000-0000000000ff")).rejects.toMatchObject({ status: 404 });
    await expect(combineBills(actor, "00000000-0000-4000-8000-0000000000ff", id)).rejects.toMatchObject({ status: 404 });
    expect(await getSession(h, id)).toMatchObject({ status: "awaiting_payment", combined_cents: 0, checkout_attempt: 0 });
  });

  it("either bill still running or paused: stop it first", async () => {
    const { actor } = h.staff;
    const stopped = await tableBill({ table: "Table 1", minutes: 60 });
    const { sessionId: running } = await startSession(actor, h.tableId("Table 2"), at(0));
    const { sessionId: paused } = await startSession(actor, h.tableId("Table 3"), at(0));
    await pauseSession(actor, paused, at(10));

    await expectUntouched([stopped, running, paused], async () => {
      await conflicts(combine(stopped, running), "Table 2 is still running. Stop it first.");
      await conflicts(combine(stopped, paused), "Table 3 is still running. Stop it first.");
      await conflicts(combine(running, stopped), /Stop this table first/);
      await conflicts(combine(paused, stopped), /Stop this table first/);
      await conflicts(combine(running, paused), /Stop this table first/);
    });
    // A counter sale has no timer and is always stopped: it is the table that has to stop.
    const counter = await counterBill({ custom: 500 });
    await conflicts(combine(counter, running), "Table 2 is still running. Stop it first.");
  });

  it("a source that is already on a bill, paid or void; a target that is on a bill, paid or void", async () => {
    const { managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const on = await tableBill({ table: "Table 2", minutes: 60 });
    const paid = await tableBill({ table: "Table 3", minutes: 60 });
    const voided = await tableBill({ table: "Table 4", minutes: 60 });
    const free = await tableBill({ table: "Table 5", minutes: 60 });
    await combine(target, on);
    await payCash(paid);
    await voidSession(managerActor, manager, voided, "Walked out", at(70));

    await expectUntouched([target, on, paid, voided, free], async () => {
      await conflicts(combine(free, on), /already on another bill/);
      await conflicts(combine(target, on), /already on another bill/);
      await conflicts(combine(free, paid), "Table 3 has already been paid.");
      await expect(combine(free, voided)).rejects.toBeInstanceOf(TransitionError);
      await refusedAsCombined(combine(on, free));
      await expect(combine(paid, free)).rejects.toBeInstanceOf(TransitionError);
      await expect(combine(voided, free)).rejects.toBeInstanceOf(TransitionError);
    });
  });

  it("a share of a split bill can't take another bill; it can only go on one", async () => {
    const { actor } = h.staff;
    const split = await tableBill({ table: "Table 1", minutes: 60 });
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(61))).partIds;
    const other = await tableBill({ table: "Table 2", minutes: 60 });
    await expectUntouched([part, other], async () => {
      await conflicts(combine(part, other), /Nothing can be added to a share of a split bill/);
    });
    await combine(other, part);
    expect(await getSession(h, other)).toMatchObject({ combined_cents: 1250, total_cents: 3750 });
  });

  it("a share of the bill it would go on: merge it back instead", async () => {
    const { actor } = h.staff;
    const split = await tableBill({ table: "Table 1", minutes: 60 });
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(61))).partIds;
    await expectUntouched([split, part], async () => {
      await conflicts(combine(split, part), "That is a share of this bill. Merge it back instead.");
    });
  });

  it("one level only: a bill with bills on it can't go on another, and a bill on another can't take any", async () => {
    const a = await tableBill({ table: "Table 1", minutes: 60 });
    const b = await tableBill({ table: "Table 2", minutes: 60 });
    const c = await tableBill({ table: "Table 3", minutes: 60 });
    await combine(a, b);
    await expectUntouched([a, b, c], async () => {
      await conflicts(combine(c, a), /Table 1 has other bills on it\. Take them off it first, then put each one on this bill\./);
      await refusedAsCombined(combine(b, c));
    });
    // Taking them off first is the way round it.
    await uncombine(b);
    await combine(c, a);
    await combine(c, b);
    expect(await getSession(h, c)).toMatchObject({ combined_cents: 5000, total_cents: 7500 });
    await expectBillAddsUp(h, c);
  });

  it("a bill with nothing to pay can't be put on another, however it got there", async () => {
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const empty = (await openCounterSale(h.staff.actor, at(1))).sessionId;
    const free = await tableBill({ table: "Table 2", minutes: 60, discount: "D_10" });
    await setDiscount(h.staff.actor, null, free, { discountId: "D_ALL" });
    expect(await totalOf(free)).toBe(0);
    await expectUntouched([target, empty, free], async () => {
      await conflicts(combine(target, empty), "There's nothing to pay on Counter sale.");
      await conflicts(combine(target, free), "There's nothing to pay on Table 2.");
    });
  });

  it("a bill with comp entry fees on it can't go on another bill, but other bills can go on it", async () => {
    const { actor } = h.staff;
    const { compId } = await createComp(actor, {
      name: "Friday 8-Ball",
      startsAt: "2026-12-11T19:00:00+11:00",
      format: "single",
      raceTo: 2,
      finalRaceTo: 3,
      gfReset: true,
      entryFeeCents: 1000,
      listed: true,
    });
    await addCompPlayer(actor, compId, "Sam");
    await addCompPlayer(actor, compId, "Jo");
    const comp = await getComp(compId);
    const [sam, jo] = comp.players.map((p) => p.id);
    const { sessionId: fees } = await takeCompFees(actor, compId, [sam, jo]);
    const table = await tableBill({ table: "Table 1", minutes: 60 });

    await expectUntouched([fees, table], async () => {
      await conflicts(combine(table, fees), /comp entry fees on it, so it can't go on another bill/);
    });
    await combine(fees, table);
    expect(await getSession(h, fees)).toMatchObject({ combined_cents: 2500, total_cents: 4500 });
    await expectBillAddsUp(h, fees);

    // Paying the sale pays the fees, once, at their full price; the table's bill is paid with it.
    await payCash(fees);
    await expectPaidWith(fees, [table]);
    expect((await getComp(compId)).players.map((p) => [p.name, p.fee, p.feeSessionId])).toEqual([
      ["Sam", "paid", fees],
      ["Jo", "paid", fees],
    ]);
    expect((await getComp(compId)).poolCents).toBe(2000);
  });

  it("a card request live on either bill: cancel it first", async () => {
    const { actor } = h.staff;
    const a = await tableBill({ table: "Table 1", minutes: 60 });
    const b = await tableBill({ table: "Table 2", minutes: 60 });
    await chargeCard(actor, a);
    await expectUntouched([a, b], async () => {
      await conflicts(combine(a, b), LIVE);
      await conflicts(combine(b, a), "Cancel the card request on the Terminal for Table 1 first.");
    });
    await cancelCheckout(actor, a);
    await chargeCard(actor, b);
    await expectUntouched([a, b], async () => {
      await conflicts(combine(a, b), "Cancel the card request on the Terminal for Table 2 first.");
      await conflicts(combine(b, a), LIVE);
    });
    await cancelCheckout(actor, b);
    await combine(a, b);
    expect(await totalOf(a)).toBe(5000);
  });

  it("cash handed to Square POS for either bill: finish or cancel that sale first", async () => {
    const a = await tableBill({ table: "Table 1", minutes: 60 });
    const b = await tableBill({ table: "Table 2", minutes: 60 });
    const state = linkData((await startCashHandoff(h.staff.actor, a)).url).state;
    await expectUntouched([a, b], async () => {
      await conflicts(combine(a, b), /Cash for this bill was sent to Square POS at .*Finish or cancel that sale in Square POS first/);
      await conflicts(combine(b, a), /Cash for Table 1 was sent to Square POS at /);
    });
    await handlePosReturn(JSON.stringify({ status: "error", error_code: "payment_canceled", state }));
    await combine(a, b);
    expect(await totalOf(a)).toBe(5000);

    // A hand-off nobody finished for 30 minutes no longer holds a bill.
    const c = await tableBill({ table: "Table 3", minutes: 60 });
    const d = await tableBill({ table: "Table 4", minutes: 60 });
    await startCashHandoff(h.staff.actor, d);
    await conflicts(combine(c, d), /Cash for Table 4 was sent to Square POS/);
    await ageHandoffs("31 minutes");
    await combine(c, d);
    expect(await totalOf(c)).toBe(5000);
  });

  it("a bill can have 20 others on it at most; the 21st is refused, and a place opens up when one comes off", async () => {
    const target = await billOf(1000);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await billOf(100 + i);
      await combine(target, id);
      ids.push(id);
    }
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 20 * 100 + (19 * 20) / 2, total_cents: 1000 + 2000 + 190 });
    const extra = await billOf(500);
    await conflicts(combine(target, extra), "A bill can have 20 others on it at most.");
    expect(await getSession(h, extra)).toMatchObject({ status: "awaiting_payment", combined_into: null });
    await uncombine(ids[7]);
    await combine(target, extra);
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 2190 - 107 + 500 });
    await expectBillAddsUp(h, target);
  });

  it("what is put on one bill can't go past what one bill can hold", async () => {
    const target = await billOf(1000);
    const big = await billOf(9_900_000);
    const tooMuch = await billOf(100_001);
    const justRight = await billOf(100_000);
    await combine(target, big);
    await conflicts(combine(target, tooMuch), "That's more than one bill can hold.");
    expect(await getSession(h, tooMuch)).toMatchObject({ status: "awaiting_payment", combined_into: null });
    await combine(target, justRight);
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 10_000_000, total_cents: 10_001_000 });
    await expectBillAddsUp(h, target);
  });
});

// ---------------------------------------------------------------------------
// C3. What a bill on another can't do, and what the bill it is on still can
// ---------------------------------------------------------------------------

describe("C3. a bill on another bill, and the bill it is on", () => {
  it("every action on a bill that is on another is refused with the same words, and changes nothing", async () => {
    const { actor, managerActor, manager } = h.staff;
    await h.sql`update public.settings set loyalty_on = true`;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 1 });
    const line = (await getItems(h, source))[0];
    const split = await tableBill({ table: "Table 3", minutes: 60 });
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(61))).partIds;
    const counter = await counterBill({ custom: 300 });
    await combine(target, source);
    await combine(target, part);
    await combine(target, counter);
    const before = await Promise.all([source, part, counter, target].map((id) => snap(id)));

    for (const id of [source, counter]) {
      await refusedAsCombined(addItem(actor, id, "VAR_COKE", 1));
      await refusedAsCombined(addCustomItem(actor, id, "Chalk", 250));
      await refusedAsCombined(removeItem(actor, id, line.id));
      await refusedAsCombined(setDiscount(actor, null, id, { discountId: "D_10" }));
      await refusedAsCombined(setDiscount(managerActor, manager, id, { custom: { name: "Mates", kind: "amount", value: 100 } }));
      await refusedAsCombined(removeDiscount(actor, id));
      await refusedAsCombined(splitBill(actor, id, { ways: 2 }));
      await refusedAsCombined(chargeCard(actor, id));
      await refusedAsCombined(resendCheckout(actor, id));
      await refusedAsCombined(cancelCheckout(actor, id));
      await refusedAsCombined(payCash(id));
      await refusedAsCombined(payCard(id));
      await refusedAsCombined(markPaidCheckingPos(actor, id, "cash", { cardConfirmed: false }, at(100)));
      await refusedAsCombined(startCashHandoff(actor, id));
      await refusedAsCombined(setDetails(actor, id, { customerName: "Pat" }));
      await refusedAsCombined(releaseTable(actor, id));
      await refusedAsCombined(voidSession(managerActor, manager, id, "Walked out", at(70)));
      await refusedAsCombined(reversePaid(managerActor, manager, id, "Wrong bill"));
      await refusedAsCombined(discardCounterSale(actor, id));
      await refusedAsCombined(attachMember(actor, id, { phone: "0412 345 678", name: "Sam" }));
    }
    await refusedAsCombined(editTimes(managerActor, manager, source, "Wrong times", [], at(70)));
    await refusedAsCombined(transferSession(actor, source, h.tableId("Table 5"), at(70)));
    await refusedAsCombined(pauseSession(actor, source, at(70)));
    await refusedAsCombined(resumeSession(actor, source, at(70)));
    await refusedAsCombined(stopSession(actor, source, at(70)));
    await refusedAsCombined(continueSession(actor, source, { countGap: true }, at(70)));
    // A share that is on another bill can't be merged back either.
    await refusedAsCombined(mergeBack(actor, part, at(70)));
    await refusedAsCombined(markPaid(actor, part, "cash", { cardConfirmed: false }));

    expect(await Promise.all([source, part, counter, target].map((id) => snap(id)))).toEqual(before);
    expect(await getCheckouts(h, source)).toHaveLength(0);
    expect(h.gateway.creates).toHaveLength(0);
    expect(await records(source)).toHaveLength(0);
    for (const id of [source, part, counter]) expect(await auditActions(h, id)).toEqual(expect.not.arrayContaining(["session.void", "session.mark_paid", "session.split", "session.set_discount"]));
  });

  it("the bill it is on can still be discounted, have items put on and taken off, and be split, charged and paid", async () => {
    const { actor, managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 1, discount: "D_10" }); // 2655
    await combine(target, source);

    await setDetails(actor, target, { customerName: "Pat", note: "Birthday" });
    expect(await getSession(h, target)).toMatchObject({ customer_name: "Pat", note: "Birthday", combined_cents: 2655 });
    let attempt = (await getSession(h, target)).checkout_attempt;

    await setDiscount(actor, null, target, { discountId: "D_125" });
    // 12.5% of the whole: 2500 + 2655 = 5155 is $6.44 off.
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 644, total_cents: 5155 - 644, checkout_attempt: ++attempt });
    await expectBillAddsUp(h, target);
    const water = (await addItem(actor, target, "VAR_WATER", 2)).itemId;
    await addCustomItem(actor, target, "Chalk", 250);
    await expectBillAddsUp(h, target);
    await removeItem(actor, target, water);
    expect(await getSession(h, target)).toMatchObject({ items_cents: 250, combined_cents: 2655, checkout_attempt: attempt + 3 });
    await removeDiscount(actor, target);
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 0, total_cents: 2500 + 250 + 2655 });
    await expectBillAddsUp(h, target);

    // Times can be changed too: the bill moves by exactly the table time it loses.
    const [iv] = await getIntervals(h, target);
    const was = await totalOf(target);
    const edited = await editTimes(managerActor, manager, target, "Timer left running", [{ id: iv.id, startedAt: at(0), endedAt: at(45) }], at(120));
    expect(edited.totalCents).toBe(was - 625);
    expect(await getSession(h, target)).toMatchObject({ billed_minutes: 45, combined_cents: 2655, total_cents: was - 625 });
    await expectBillAddsUp(h, target);

    expect(await chargeCard(actor, target)).toMatchObject({ kind: "sent", amountCents: was - 625 });
    await cancelCheckout(actor, target);
    expect(await payCard(target)).toMatchObject({ kind: "paid", amountCents: was - 625 });
    await expectPaidWith(target, [source]);
  });

  it("the bill it is on can't go back to running, be voided, or be thrown away, until they are taken off", async () => {
    const { actor, managerActor, manager } = h.staff;
    const table = await tableBill({ table: "Table 1", minutes: 60 });
    const empty = (await openCounterSale(actor, at(1))).sessionId;
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    const source2 = await tableBill({ table: "Table 3", minutes: 60 });
    await combine(table, source);
    await combine(empty, source2);
    expect(await totalOf(empty)).toBe(2500);

    await conflicts(continueSession(actor, table, { countGap: true }, at(70)), "This bill has other bills on it, so it can't go back to running. Take them off first.");
    await conflicts(voidSession(managerActor, manager, table, "Walked out", at(70)), "This bill has other bills on it. Take them off first (they go back to the Unpaid list), then void it.");
    await conflicts(voidSession(managerActor, manager, empty, "Walked out", at(70)), /Take them off first/);
    await conflicts(discardCounterSale(actor, empty), "Only an empty counter sale can be thrown away. This one has other bills on it: take them off first.");
    expect(await getSession(h, table)).toMatchObject({ status: "awaiting_payment", combined_cents: 2500 });
    expect(await getSession(h, empty)).toMatchObject({ status: "awaiting_payment", combined_cents: 2500 });
    expect(await getSession(h, source)).toMatchObject({ status: "combined" });

    // Taken off, they work again.
    await uncombine(source);
    await continueSession(actor, table, { countGap: true }, at(70));
    expect(await getSession(h, table)).toMatchObject({ status: "running", combined_cents: 0 });
    await uncombine(source2);
    await discardCounterSale(actor, empty, at(71));
    expect((await getSession(h, empty)).status).toBe("void");
    // A void bill with bills on it would have written them off unseen: the one with none can be voided.
    await voidSession(managerActor, manager, source, "Walked out", at(72));
    expect((await getSession(h, source)).status).toBe("void");
  });

  it("a split can take more than the bill's own lines hold, because it comes off the whole total", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 }); // 2500
    const source = await tableBill({ table: "Table 2", minutes: 60 }); // 2500
    await combine(target, source);

    const { partIds } = await splitBill(actor, target, { amountCents: 4000 }, at(61));
    expect(await getSession(h, target)).toMatchObject({ split_off_cents: 4000, combined_cents: 2500, total_cents: 1000 });
    expect(await getSession(h, partIds[0])).toMatchObject({ kind: "part", total_cents: 4000 });
    await expectFamilyAddsUp(h, target);
    expect(await getSession(h, source)).toMatchObject({ status: "combined", total_cents: 2500 });

    // Taking the other bill off would leave less (2500) than has been split off (4000): refused, nothing is kept.
    const before = [await snap(target), await snap(source)];
    await conflicts(uncombine(source), "That would leave less on this bill than has been split off it. Merge the parts back first.");
    expect([await snap(target), await snap(source)]).toEqual(before);
    expect(await auditActions(h, source)).not.toContain("session.uncombined");

    // Merging the share back is what makes room.
    await mergeBack(actor, partIds[0], at(62));
    await uncombine(source);
    expect(await getSession(h, target)).toMatchObject({ split_off_cents: 0, combined_cents: 0, total_cents: 2500 });
    await expectFamilyAddsUp(h, target);
  });

  it("a split that leaves enough lets the other bill come off, and the shares stay out of the way", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await combine(target, source);
    const { partIds } = await splitBill(actor, target, { ways: 4 }, at(61)); // 5000 / 4 = 1250 × 3 off
    expect(await getSession(h, target)).toMatchObject({ split_off_cents: 3750, total_cents: 1250 });
    await expectFamilyAddsUp(h, target);
    expect(partIds).toHaveLength(3);
    // 5000 − 3750 = 1250 is what is left on the whole; 2500 would go if the source came off: not allowed.
    await conflicts(uncombine(source), /less on this bill than has been split off/);
    // Putting another bill on is always fine.
    const more = await counterBill({ custom: 1000 });
    await combine(target, more);
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 3500, split_off_cents: 3750, total_cents: 2250 });
    await expectFamilyAddsUp(h, target);
  });

  it("a share whose bill has been put on another bill can't be merged back until that bill comes off", async () => {
    const { actor } = h.staff;
    const split = await tableBill({ table: "Table 1", minutes: 60 }); // 2500
    const host = await tableBill({ table: "Table 2", minutes: 60 });
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(61))).partIds;
    await combine(host, split);

    await conflicts(mergeBack(actor, part, at(62)), "The bill this share came from has been put on another bill. Take it back off that bill first, then merge the share.");
    expect(await getSession(h, part)).toMatchObject({ status: "awaiting_payment", merged: false });
    expect(await getSession(h, split)).toMatchObject({ status: "combined", total_cents: 1250, split_off_cents: 1250 });

    await uncombine(split);
    await mergeBack(actor, part, at(63));
    expect(await getSession(h, split)).toMatchObject({ status: "awaiting_payment", split_off_cents: 0, total_cents: 2500 });
    await expectFamilyAddsUp(h, split);
    await expectBillAddsUp(h, host);
  });
});

// ---------------------------------------------------------------------------
// C4. Taking a bill off
// ---------------------------------------------------------------------------

describe("C4. taking a bill off the one it is on", () => {
  it("it is awaiting payment again and still off its table; the other bill drops by exactly its amount; both are audited", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60, coke: 1 });
    const source = await tableBill({ table: "Table 2", minutes: 85, coke: 2, discount: "D_10" }); // 3542 + 900 − 444 = 3998
    const own = await totalOf(target);
    const brought = await totalOf(source);
    await combine(target, source);
    const attempt = (await getSession(h, target)).checkout_attempt;

    await uncombine(source);
    expect(await getSession(h, source)).toMatchObject({ status: "awaiting_payment", combined_into: null, current_table_id: null, total_cents: brought });
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 0, total_cents: own, checkout_attempt: attempt + 1 });
    expect(await occupiedTables(h)).toEqual(["Table 1"]);
    await expectBillAddsUp(h, target);
    await expectBillAddsUp(h, source);

    const [off] = await audits(h, target, "session.uncombine");
    expect(off.actor_staff_id).toBe(actor.staffId);
    expect(off.before).toMatchObject({ combined_cents: brought, total_cents: own + brought });
    expect(off.after).toMatchObject({ bill_id: source, label: "Table 2", amount_cents: brought, combined_cents: 0, total_cents: own });
    const [back] = await audits(h, source, "session.uncombined");
    expect(back.actor_staff_id).toBe(actor.staffId);
    expect(back.before).toMatchObject({ status: "combined", combined_into: target });
    expect(back.after).toMatchObject({ status: "awaiting_payment", combined_into: null, was_on: target, total_cents: brought });

    // It is its own bill again, on the Unpaid list and counted off the floor, and can be paid, split or put elsewhere.
    expect((await getUnpaid()).sessions.map((s) => s.id).sort()).toEqual([target, source].sort());
    expect((await getFloor()).unpaidOffTableCount).toBe(1);
    expect(await payCash(source)).toMatchObject({ kind: "paid", amountCents: cashDueCents(brought) });
    expect(await getSession(h, target)).toMatchObject({ status: "awaiting_payment" });
  });

  it("refuses a bill that isn't on another, one that doesn't exist, and a bill paid on another", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await conflicts(uncombine(target), "This bill isn't on another bill.");
    await conflicts(uncombine(source), "This bill isn't on another bill.");
    await expect(uncombineBill(actor, "nope")).rejects.toMatchObject({ status: 404 });
    await expect(uncombineBill(actor, "00000000-0000-4000-8000-0000000000ff")).rejects.toMatchObject({ status: 404 });

    await combine(target, source);
    await conflicts(uncombine(target), "This bill isn't on another bill.");
    await payCash(target);
    await conflicts(uncombine(source), "This bill was paid on another bill, so it can't come off it now. A manager can reverse that bill's payment first.");
    expect(await getSession(h, source)).toMatchObject({ status: "paid", combined_into: target });
    await expectBillAddsUp(h, target);

    // A manager reverses the payment, and then it can come off.
    await reverse(target);
    await uncombine(source);
    expect(await getSession(h, source)).toMatchObject({ status: "awaiting_payment", combined_into: null, settled_at: null });
    expect(await getSession(h, target)).toMatchObject({ status: "awaiting_payment", combined_cents: 0, total_cents: 2500 });
  });

  it("refused while the bill it is on has a card request live or cash with Square POS", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await combine(target, source);

    await chargeCard(actor, target);
    await conflicts(uncombine(source), "The bill this one is on is on the Terminal. Cancel that card request first.");
    expect(await getSession(h, source)).toMatchObject({ status: "combined", combined_into: target });
    await cancelCheckout(actor, target);

    const state = linkData((await startCashHandoff(actor, target)).url).state;
    await conflicts(uncombine(source), /Cash for the bill this one is on was sent to Square POS at /);
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 2500, total_cents: 5000 });
    await handlePosReturn(JSON.stringify({ status: "error", error_code: "payment_canceled", state }));

    await uncombine(source);
    expect(await getSession(h, target)).toMatchObject({ combined_cents: 0, total_cents: 2500 });
  });
});

// ---------------------------------------------------------------------------
// C5. Paying the bill they are on, and reversing it
// ---------------------------------------------------------------------------

describe("C5. paying the bill with others on it", () => {
  /** A target with two bills on it: a table's bill with items and a discount, and a counter sale. */
  async function threeBills(): Promise<{ target: string; a: string; b: string; total: number }> {
    const target = await tableBill({ table: "Table 1", minutes: 60, coke: 1 });
    const a = await tableBill({ table: "Table 2", minutes: 85, coke: 1, discount: "D_10" });
    const b = await counterBill({ chips: 1, custom: 252 });
    await combine(target, a);
    await combine(target, b);
    return { target, a, b, total: await totalOf(target) };
  }

  it("Mark paid, cash: each bill on it is paid the same way, for nothing of its own; the money is on the one bill", async () => {
    const { actor } = h.staff;
    const { target, a, b, total } = await threeBills();
    expect(total).toBe(2950 + (3542 + 450 - 399) + 852);
    const out = await markPaid(actor, target, "cash", { cardConfirmed: false }, at(100));
    expect(out).toMatchObject({ kind: "paid", method: "cash", via: "staff", amountCents: cashDueCents(total) });

    expect(await getSession(h, target)).toMatchObject({
      status: "paid",
      settled_method: "cash",
      settled_via: "staff",
      settled_by: actor.staffId,
      settled_cents: cashDueCents(total),
      total_cents: total,
    });
    expect((await getSession(h, target)).settled_at).toEqual(at(100));
    await expectPaidWith(target, [a, b]);
    expect((await getSession(h, a)).settled_by).toBe(actor.staffId);
    expect((await getSession(h, a)).settled_at).toEqual(at(100));
    // One sale for the whole amount goes to Square, from the bill that was paid.
    expect(await records(target)).toEqual([expect.objectContaining({ amount_cents: cashDueCents(total), bill_cents: total })]);
    // They keep their own figures.
    expect(await getSession(h, a)).toMatchObject({ total_cents: 3593, items_cents: 450, discount_cents: 399, billed_minutes: 85 });
  });

  it("Mark paid, card", async () => {
    const { target, a, b, total } = await threeBills();
    expect(await payCard(target)).toMatchObject({ kind: "paid", method: "card", amountCents: total });
    await expectPaidWith(target, [a, b]);
    expect(await getSession(h, a)).toMatchObject({ settled_method: "card", settled_via: "staff" });
    expect(await records(target)).toHaveLength(0);
  });

  it("the Terminal: Square's webhook completing the card request", async () => {
    const { actor } = h.staff;
    const { target, a, b, total } = await threeBills();
    expect(await chargeCard(actor, target)).toMatchObject({ kind: "sent", amountCents: total });
    await webhookPaid("chk_1", target, total);
    expect(await getSession(h, target)).toMatchObject({ status: "paid", settled_method: "card", settled_via: "square_webhook", settled_cents: total });
    await expectPaidWith(target, [a, b]);
    expect(await audits(h, target, "payment.conflict")).toHaveLength(0);
  });

  it("the Terminal: the check against Square (sync) completing the card request", async () => {
    const { actor } = h.staff;
    const { target, a, b, total } = await threeBills();
    await chargeCard(actor, target);
    h.gateway.getFor.set("chk_1", "COMPLETED");
    await syncCheckout(actor, target);
    expect(await getSession(h, target)).toMatchObject({ status: "paid", settled_method: "card", settled_cents: total });
    await expectPaidWith(target, [a, b]);
  });

  it("cash confirmed through the Square POS hand-off", async () => {
    const { actor } = h.staff;
    const { target, a, b, total } = await threeBills();
    const out = await startCashHandoff(actor, target);
    expect(out.amountCents).toBe(cashDueCents(total));
    const link = linkData(out.url);
    // What staff see in Square POS says what the sale is for.
    expect(link.notes).toMatch(new RegExp(` · with Table 2, Counter sale · ref ${target.slice(0, 8)}$`));
    const sale = h.gateway.posSale({ amountCents: out.amountCents, note: link.notes });
    expect(await handlePosReturn(okCallback(link.state, sale.orderId))).toMatchObject({ result: "paid" });
    expect(await getSession(h, target)).toMatchObject({ status: "paid", settled_method: "cash", settled_via: "square_api" });
    await expectPaidWith(target, [a, b]);
    expect(await getSession(h, a)).toMatchObject({ settled_via: "square_api", settled_method: "cash" });
  });

  it("cash found in Square POS by Mark paid, and by the check", async () => {
    const { actor } = h.staff;
    const one = await threeBills();
    const out = await startCashHandoff(actor, one.target);
    h.gateway.posSale({ amountCents: out.amountCents, note: linkData(out.url).notes });
    expect(await markPaidCheckingPos(actor, one.target, "cash", { cardConfirmed: false }, at(100))).toMatchObject({ kind: "paid", via: "square_api" });
    await expectPaidWith(one.target, [one.a, one.b]);

    await fresh();
    const two = await threeBills();
    const out2 = await startCashHandoff(h.staff.actor, two.target);
    h.gateway.posSale({ amountCents: out2.amountCents, note: linkData(out2.url).notes });
    expect(await checkCashHandoff(h.staff.actor, two.target)).toEqual({ paid: true });
    expect(await getSession(h, two.target)).toMatchObject({ status: "paid", settled_via: "square_api" });
    await expectPaidWith(two.target, [two.a, two.b]);
  });

  it("only the bills on it are paid with it: another bill that is unpaid stays unpaid", async () => {
    const { target, a } = await threeBills();
    const other = await tableBill({ table: "Table 4", minutes: 60 });
    await payCard(target);
    expect(await getSession(h, other)).toMatchObject({ status: "awaiting_payment", combined_into: null, settled_at: null });
    expect(await getSession(h, a)).toMatchObject({ status: "paid" });
  });

  it("once they are paid they can't be touched: not taken off, put on another bill, or paid again; the bill itself can't take more", async () => {
    const { actor, managerActor, manager } = h.staff;
    const { target, a } = await threeBills();
    const extra = await tableBill({ table: "Table 4", minutes: 60 });
    await payCard(target);
    const before = [await snap(a), await snap(target)];

    await conflicts(uncombine(a), /was paid on another bill/);
    await conflicts(combine(extra, a), "Table 2 has already been paid.");
    await expect(combine(target, extra)).rejects.toBeInstanceOf(TransitionError);
    await expect(payCash(a)).rejects.toBeInstanceOf(TransitionError);
    await expect(addItem(actor, a, "VAR_COKE", 1)).rejects.toBeInstanceOf(TransitionError);
    await expect(splitBill(actor, a, { ways: 2 })).rejects.toBeInstanceOf(TransitionError);
    await expect(voidSession(managerActor, manager, a, "Walked out", at(120))).rejects.toBeInstanceOf(TransitionError);
    expect([await snap(a), await snap(target)]).toEqual(before);
  });

  it("reversing the payment on the bill makes each bill on it wait on it again, exactly as before; it can then be paid again", async () => {
    const { managerActor, manager } = h.staff;
    const { target, a, b, total } = await threeBills();
    await payCash(target);
    const paidA = await snap(a);
    await reverse(target);

    expect(await getSession(h, target)).toMatchObject({ status: "awaiting_payment", settled_method: null, settled_cents: null, combined_cents: total - 2950, total_cents: total });
    await expectCombinedAgain(target, [a, b]);
    expect(await getSession(h, a)).toMatchObject({ total_cents: 3593, combined_into: target });
    for (const id of [a, b]) {
      const [row] = await audits(h, id, "session.reverse_paid_combined");
      expect(row.actor_staff_id).toBe(managerActor.staffId);
      expect(row.approved_by_staff_id).toBe(manager.id);
      expect(row.reason).toBe("Wrong bill");
      expect(row.after).toMatchObject({ status: "combined", combined_into: target });
    }
    const [onTarget] = await audits(h, target, "session.reverse_paid");
    expect(onTarget.after).toMatchObject({ status: "awaiting_payment", combined: expect.arrayContaining([a, b]) });
    expect((onTarget.after?.combined as string[]).length).toBe(2);
    // The sale that went to Square (cash) comes back out of it.
    expect(await records(target)).toEqual(expect.arrayContaining([expect.objectContaining({ want: "recorded" })]));

    // Paid again, they are paid again.
    await payCard(target, 110);
    await expectPaidWith(target, [a, b]);
    expect((await getSession(h, a)).settled_at).toEqual(at(110));
    expect(await snap(a)).not.toEqual(paidA);
    expect((await audits(h, a, "session.paid_combined")).length).toBe(2);
  });

  it("a bill that was paid on another has no payment of its own to reverse", async () => {
    const { managerActor, manager } = h.staff;
    const { target, a } = await threeBills();
    await payCash(target);
    await conflicts(reversePaid(managerActor, manager, a, "Wrong bill"), "This bill was paid on another bill. Reverse that bill's payment instead.");
    expect(await getSession(h, a)).toMatchObject({ status: "paid", combined_into: target });
    expect(await getSession(h, target)).toMatchObject({ status: "paid" });
    await expectBillAddsUp(h, target);
  });

  it("a bill reversed, then taken off, then paid, pays only what is on it", async () => {
    const { target, a, b } = await threeBills();
    await payCash(target);
    await reverse(target);
    await uncombine(a);
    const left = await totalOf(target);
    expect(left).toBe(2950 + 852);
    await payCard(target, 120);
    expect(await getSession(h, a)).toMatchObject({ status: "awaiting_payment", combined_into: null, settled_at: null });
    await expectPaidWith(target, [b]);
  });
});

describe("C5b. money that arrives out of step with the bills", () => {
  it("a bill paid on another has nothing of its own to refund or print a receipt for", async () => {
    const { actor, managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await combine(target, source);
    await payCard(target);
    await conflicts(refundSession(actor, manager, source, "Wrong bill", 100), "Nothing was collected on this bill, so there is nothing to refund.");
    await conflicts(printReceipt(managerActor, source), "Nothing was collected on this bill, so there is no receipt to print.");
    expect(await getSession(h, source)).toMatchObject({ status: "paid", refunded_cents: 0, settled_cents: 0 });
  });

  it("a card payment that completes on a bill after it was put on another is flagged, and the bill stays on it unpaid", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await chargeCard(actor, source);
    await cancelCheckout(actor, source);
    await combine(target, source);
    await webhookPaid("chk_1", source, 2500);

    expect(await getSession(h, source)).toMatchObject({ status: "combined", combined_into: target, settled_at: null, settled_cents: null });
    const [conflict] = await audits(h, source, "payment.conflict");
    expect(conflict.reason).toMatch(/session is combined\. Check Square and refund if needed/);
    expect(await getSession(h, target)).toMatchObject({ status: "awaiting_payment", total_cents: 5000 });
    await expectBillAddsUp(h, source);
  });

  it("a card request from before another bill was put on, completing late: the bill is paid for what was taken and the shortfall is flagged", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await chargeCard(actor, target); // $25.00
    await cancelCheckout(actor, target);
    await combine(target, source); // now $50.00
    await webhookPaid("chk_1", target, 2500);

    expect(await getSession(h, target)).toMatchObject({ status: "paid", settled_cents: 2500, total_cents: 5000 });
    await expectPaidWith(target, [source]);
    const [conflict] = await audits(h, target, "payment.conflict");
    expect(conflict.after).toMatchObject({ total_cents: 5000, difference_cents: 2500 });
    expect(conflict.reason).toMatch(/Collect the other \$25\.00 from the customer/);
  });

  it("a card that completes on the Terminal after staff took cash for the bill changes nothing on the bills on it", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    await combine(target, source);
    await chargeCard(actor, target);
    h.gateway.cancelFor.set("chk_1", "CANCELED");
    await payCash(target);
    const before = [await snap(target), await snap(source)];
    await webhookPaid("chk_1", target, 5000);
    expect([await snap(target), await snap(source)]).toEqual(before);
    expect(await audits(h, target, "payment.conflict")).toHaveLength(1);
    expect(await audits(h, source, "session.paid_combined")).toHaveLength(1);
    await expectPaidWith(target, [source]);
  });
});

// ---------------------------------------------------------------------------
// C6. What the screens read
// ---------------------------------------------------------------------------

describe("C6. what the bills look like to the app", () => {
  /** Table 1 ("Pat") with, on it: a counter sale, Table 2 ("Jo") and a share of Table 3's bill. */
  async function build(): Promise<{ target: string; counter: string; table: string; part: string; split: string }> {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60, customer: "Pat" }); // 2500
    const counter = await counterBill({ chips: 1, custom: 252, opened: at(1) }); // 852
    const table = await tableBill({ table: "Table 2", minutes: 60, coke: 1, water: 1, discount: "D_10", customer: "Jo", start: at(5) }); // 2925
    const split = await tableBill({ table: "Table 3", minutes: 60 });
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(80))).partIds; // 1250
    // Put on in neither the order they were opened in nor its reverse.
    await combine(target, table);
    await combine(target, part);
    await combine(target, counter);
    return { target, counter, table, part, split };
  }

  it("the bill lists the bills on it, oldest first, with each one's amount, GST and minutes; the total is theirs added to its own", async () => {
    const { target, counter, table, part } = await build();
    const { session } = await getSessionDetail(target);
    expect(session).toMatchObject({ status: "awaiting_payment", combinedCents: 852 + 2925 + 1250, totalCents: 2500 + 852 + 2925 + 1250, combinedInto: null });
    expect(session.combined).toEqual([
      { id: counter, kind: "counter", label: "Counter sale", customerName: null, amountCents: 852, gstCents: 77, billedMinutes: 0 },
      { id: table, kind: "table", label: "Table 2", customerName: "Jo", amountCents: 2925, gstCents: 241, billedMinutes: 60 },
      { id: part, kind: "part", label: "Table 3 · share", customerName: null, amountCents: 1250, gstCents: 114, billedMinutes: 0 },
    ]);
    expect(session.combined.reduce((n, c) => n + c.amountCents, 0)).toBe(session.combinedCents);
    // The bill's own lines are its own: they are not mixed with theirs.
    expect(session.itemsCents).toBe(0);
    expect(session.items).toEqual([]);
    expect(session.discount).toBeNull();
  });

  it("the bill that is on another says which, is called combined, and still shows its own total and lines", async () => {
    const { target, table, part, counter } = await build();
    const { session } = await getSessionDetail(table);
    expect(session).toMatchObject({
      status: "combined",
      kind: "table",
      totalCents: 2925,
      itemsCents: 750,
      combinedCents: 0,
      combined: [],
      currentTableId: null,
      combinedInto: { id: target, label: "Table 1", customerName: "Pat" },
      billedMinutes: 60,
    });
    expect(session.items.map((i) => i.name)).toEqual(["Coke", "Water"]);
    expect(session.discount).toMatchObject({ name: "Members 10%", cents: 325 });
    expect((await getSessionDetail(part)).session).toMatchObject({ status: "combined", kind: "part", combinedInto: { id: target, label: "Table 1", customerName: "Pat" } });
    expect((await getSessionDetail(counter)).session.combinedInto).toEqual({ id: target, label: "Table 1", customerName: "Pat" });
    // A bill that is on none says so.
    expect((await getSessionDetail(target)).session.combinedInto).toBeNull();
  });

  it("the Unpaid list has the bill for the whole amount and not the ones on it; a share shows as combined on the bill it came from", async () => {
    const { target, split, part } = await build();
    const unpaid = (await getUnpaid()).sessions;
    expect(unpaid.map((s) => s.id).sort()).toEqual([target, split].sort());
    expect(unpaid.find((s) => s.id === target)).toMatchObject({ totalCents: 2500 + 852 + 2925 + 1250, combinedCents: 5027 });
    expect(unpaid.find((s) => s.id === target)?.combined).toHaveLength(3);
    expect(unpaid.find((s) => s.id === split)?.parts.map((p) => [p.id, p.status, p.amountCents])).toEqual([[part, "combined", 1250]]);
    expect((await getSessionDetail(split)).session.parts.map((p) => p.status)).toEqual(["combined"]);
  });

  it("the floor: the bill is still on its table and the ones on it have none; they are not counted as unpaid off a table", async () => {
    const { actor } = h.staff;
    const { target, table, split } = await build();
    const f = await getFloor();
    // Table 3's bill keeps its table (its share is off it); Table 2's bill has left.
    expect(f.sessions.map((s) => s.id).sort()).toEqual([target, split].sort());
    expect(f.sessions.find((s) => s.id === target)).toMatchObject({ combinedCents: 5027, currentTableId: h.tableId("Table 1") });
    expect(f.unpaidOffTableCount).toBe(0);
    expect(await occupiedTables(h)).toEqual(["Table 1", "Table 3"]);
    // The table that was freed can be used.
    const { sessionId } = await startSession(actor, h.tableId("Table 2"), at(100));
    expect((await getSession(h, sessionId)).status).toBe("running");
    expect((await getSession(h, table)).current_table_id).toBeNull();
  });

  it("taking the bill off puts it on the Unpaid list and the off-table count; a bill that was paid with another is paid in the detail too", async () => {
    const { target, table } = await build();
    await uncombine(table);
    expect((await getFloor()).unpaidOffTableCount).toBe(1);
    expect((await getUnpaid()).sessions.map((s) => s.id)).toContain(table);
    await combine(target, table);
    expect((await getFloor()).unpaidOffTableCount).toBe(0);

    await payCash(target);
    const { session } = await getSessionDetail(table);
    expect(session).toMatchObject({ status: "paid", settledCents: 0, combinedInto: { id: target } });
    const detail = (await getSessionDetail(target)).session;
    expect(detail.status).toBe("paid");
    // Still listed on the bill they were paid with.
    expect(detail.combined.map((c) => c.id)).toContain(table);
    expect(detail.combined).toHaveLength(3);
    expect(detail.combinedCents).toBe(5027);
    expect((await getUnpaid()).sessions.map((s) => s.id)).not.toContain(target);
  });
});

// ---------------------------------------------------------------------------
// C7. The daily summary
// ---------------------------------------------------------------------------

describe("C7. the daily summary with combined bills", () => {
  const run = async (table: string, from: string, to: string, extra: { coke?: number; water?: number; discount?: "D_10" | "D_125" } = {}): Promise<string> => {
    const { actor } = h.staff;
    const { sessionId } = await startSession(actor, h.tableId(table), local(from));
    if (extra.coke) await addItem(actor, sessionId, "VAR_COKE", extra.coke);
    if (extra.water) await addItem(actor, sessionId, "VAR_WATER", extra.water);
    if (extra.discount) await setDiscount(actor, null, sessionId, { discountId: extra.discount });
    await stopSession(actor, sessionId, local(to));
    return sessionId;
  };

  it("combining moves nothing but the extra discount the bill that stays takes; unpaid and paid show the one bill for the whole amount", async () => {
    const { actor } = h.staff;
    const target = await run("Table 1", "2026-11-20T09:00:00", "2026-11-20T10:00:00", { coke: 2, discount: "D_10" }); // 3400 − 340 = 3060
    const a = await run("Table 2", "2026-11-20T09:30:00", "2026-11-20T11:00:00", { water: 1, discount: "D_125" }); // 3750 + 300 − 506 = 3544
    const { sessionId: b } = await openCounterSale(actor, local("2026-11-20T11:30:00"));
    await addItem(actor, b, "VAR_CHIPS", 1);
    await addCustomItem(actor, b, "Chalk", 252); // 852

    const apart = await getSummary("2026-11-20");
    expect(apart.sessions).toEqual({ count: 3, billedMinutes: 60 + 90, billedCents: 3060 + 3544 + 852, tableCents: 2500 + 3750, itemsCents: 900 + 300 + 852, discountCents: 340 + 506, writtenOffCents: 0 });
    expect(apart.unpaid.count).toBe(3);

    await combine(target, a);
    await combine(target, b);

    const day = await getSummary("2026-11-20");
    // Every bill is still counted for what is its own. The one thing that moves is the discount: 10% of the
    // whole 3400 + 3544 + 852 = 7796 is $7.80, where it was $3.40 on the 3400, so $4.40 more is off.
    const combinedDay = { ...apart.sessions, billedCents: 7456 - 440, discountCents: 846 + 440 };
    expect(day.sessions).toEqual(combinedDay);
    expect(day.itemsSold).toEqual(apart.itemsSold);
    const t = day.sessions;
    expect(t.tableCents + t.itemsCents - t.discountCents - t.writtenOffCents).toBe(t.billedCents);
    expect(t.tableCents).toBe(2500 + 3750); // real table time, not what the bills brought
    expect(t.billedCents).toBe(7016);
    // Unpaid: the one bill, for the whole amount.
    expect(day.unpaid.count).toBe(1);
    expect(day.unpaid.cents).toBe(7016);
    expect(day.unpaid.items.map((r) => [r.id, r.kind, r.tableNames, r.billedMinutes, r.totalCents])).toEqual([[target, "table", "Table 1", 60, 7016]]);
    expect(JSON.stringify(day.unpaid)).not.toContain(a);
    expect(day.paidItems).toEqual([]);
    expect(day.outstandingOlder).toEqual({ count: 0, cents: 0 });

    // Paid: one payment for the whole amount, listed once.
    await markPaid(actor, target, "cash", { cardConfirmed: false }, local("2026-11-20T12:00:00"));
    const paid = await getSummary("2026-11-20");
    expect(paid.sessions).toEqual(combinedDay);
    expect(paid.unpaid).toMatchObject({ count: 0, cents: 0, items: [] });
    expect(paid.paid.cash).toMatchObject({ count: 1, cents: cashDueCents(7016) });
    expect(paid.paid.card).toEqual({ count: 0, cents: 0 });
    expect(paid.paidItems.map((p) => [p.id, p.kind, p.method, p.totalCents, p.settledCents])).toEqual([[target, "table", "cash", 7016, cashDueCents(7016)]]);
    expect(paid.squareCashOutstanding).toEqual({ count: 1, cents: cashDueCents(7016), failed: 0 });
    const paidBills = paid.paidItems.reduce((n, p) => n + (p.totalCents ?? 0), 0);
    expect(paidBills + paid.unpaid.cents).toBe(paid.sessions.billedCents);
    expect(() => JSON.stringify(paid)).not.toThrow();

    // Reversed, they are unpaid again, as one.
    await reverse(target);
    const back = await getSummary("2026-11-20");
    expect(back.sessions).toEqual(combinedDay);
    expect(back.unpaid.items.map((r) => [r.id, r.totalCents])).toEqual([[target, 7016]]);
    expect(back.paidItems).toEqual([]);
    expect(back.paid.cash).toMatchObject({ count: 0, cents: 0 });
  });

  it("the day close counts the money once: one cash payment for the whole amount", async () => {
    const { actor } = h.staff;
    const target = await run("Table 1", "2026-11-20T09:00:00", "2026-11-20T10:00:00", { coke: 1 }); // 2950
    const a = await run("Table 2", "2026-11-20T09:00:00", "2026-11-20T10:00:00"); // 2500
    await combine(target, a);
    await markPaid(actor, target, "cash", { cardConfirmed: false }, local("2026-11-20T11:00:00"));
    const { totals } = await getDayCloseState("2026-11-20");
    expect(totals).toMatchObject({
      sessionCount: 2,
      billedCents: 5450,
      cashCount: 1,
      cashCents: cashDueCents(5450),
      cardCount: 0,
      cardCents: 0,
      takingsCents: cashDueCents(5450),
      unpaidCount: 0,
      unpaidCents: 0,
    });
  });

  it("a share of a split bill and a counter sale on a bill: sessions count the bills, billed counts every amount once", async () => {
    const { actor } = h.staff;
    const split = await run("Table 3", "2026-11-20T09:00:00", "2026-11-20T10:00:00"); // 2500
    const [part] = (await splitBill(actor, split, { ways: 2 }, local("2026-11-20T10:01:00"))).partIds; // 1250 + 1250
    const target = await run("Table 1", "2026-11-20T09:00:00", "2026-11-20T10:00:00"); // 2500
    const before = (await getSummary("2026-11-20")).sessions;
    expect(before).toEqual({ count: 2, billedMinutes: 120, billedCents: 5000, tableCents: 5000, itemsCents: 0, discountCents: 0, writtenOffCents: 0 });
    await combine(target, part);
    const after = await getSummary("2026-11-20");
    expect(after.sessions).toEqual(before);
    expect(after.unpaid.items.map((r) => [r.id, r.totalCents]).sort()).toEqual([[split, 1250], [target, 3750]].sort());
    expect(after.unpaid.cents).toBe(5000);
  });

  it("a bill closed on one business day put on a bill closed on the next: each day counts its own, nothing moves between days or goes negative", async () => {
    const { actor } = h.staff;
    const source = await run("Table 2", "2026-11-20T10:00:00", "2026-11-20T11:00:00", { coke: 1, discount: "D_10" }); // 2950 − 295 = 2655
    const target = await run("Table 1", "2026-11-21T10:00:00", "2026-11-21T11:30:00"); // 3750
    const dayOneBefore = (await getSummary("2026-11-20")).sessions;
    const dayTwoBefore = (await getSummary("2026-11-21")).sessions;
    expect(dayOneBefore).toEqual({ count: 1, billedMinutes: 60, billedCents: 2655, tableCents: 2500, itemsCents: 450, discountCents: 295, writtenOffCents: 0 });
    expect(dayTwoBefore).toEqual({ count: 1, billedMinutes: 90, billedCents: 3750, tableCents: 3750, itemsCents: 0, discountCents: 0, writtenOffCents: 0 });

    await combine(target, source);
    const one = await getSummary("2026-11-20");
    const two = await getSummary("2026-11-21");
    expect(one.sessions).toEqual(dayOneBefore);
    expect(two.sessions).toEqual(dayTwoBefore);
    for (const s of [one.sessions, two.sessions]) {
      expect(s.tableCents).toBeGreaterThanOrEqual(0);
      expect(s.billedCents).toBeGreaterThanOrEqual(0);
      expect(s.tableCents + s.itemsCents - s.discountCents - s.writtenOffCents).toBe(s.billedCents);
    }
    // The one bill, for the whole amount, is on the day it was closed.
    expect(one.unpaid).toMatchObject({ count: 0, cents: 0 });
    expect(two.unpaid.items.map((r) => [r.id, r.totalCents])).toEqual([[target, 3750 + 2655]]);
    expect(two.outstandingOlder).toEqual({ count: 0, cents: 0 });
    expect(one.itemsSold).toEqual([{ productId: "VAR_COKE", name: "Coke", quantity: 1, cents: 450 }]);
    expect(two.itemsSold).toEqual([]);

    // Paid on the second day: one payment, on the day it was taken.
    await markPaid(actor, target, "card", { cardConfirmed: true }, local("2026-11-21T12:00:00"));
    const oneAfter = await getSummary("2026-11-20");
    const twoAfter = await getSummary("2026-11-21");
    expect(oneAfter.sessions).toEqual(dayOneBefore);
    expect(twoAfter.sessions).toEqual(dayTwoBefore);
    expect(oneAfter.paid.card).toEqual({ count: 0, cents: 0 });
    expect(oneAfter.paidItems).toEqual([]);
    expect(twoAfter.paid.card).toEqual({ count: 1, cents: 6405 });
    expect(twoAfter.paidItems.map((p) => [p.id, p.totalCents])).toEqual([[target, 6405]]);
  });

  it("the other way round: a bill closed on the second day put on a discounted one closed on the first", async () => {
    const { actor } = h.staff;
    const target = await run("Table 1", "2026-11-20T10:00:00", "2026-11-20T11:30:00", { discount: "D_125" }); // 3750 − 469 = 3281
    const source = await run("Table 2", "2026-11-21T10:00:00", "2026-11-21T11:00:00", { water: 1 }); // 2800
    expect(await totalOf(target)).toBe(3281);
    const dayOneBefore = (await getSummary("2026-11-20")).sessions;
    const dayTwoBefore = (await getSummary("2026-11-21")).sessions;
    expect(dayOneBefore).toEqual({ count: 1, billedMinutes: 90, billedCents: 3281, tableCents: 3750, itemsCents: 0, discountCents: 469, writtenOffCents: 0 });

    // 12.5% of the whole 3750 + 2800 = 6550 is 818.75: $8.19 off, so 5731 is owed.
    await combine(target, source);
    expect(await totalOf(target)).toBe(5731);
    const one = await getSummary("2026-11-20");
    const two = await getSummary("2026-11-21");
    // The second day is as it was. The first day's bill is counted for its own 3750 less the whole discount.
    expect(two.sessions).toEqual(dayTwoBefore);
    expect(dayTwoBefore).toEqual({ count: 1, billedMinutes: 60, billedCents: 2800, tableCents: 2500, itemsCents: 300, discountCents: 0, writtenOffCents: 0 });
    expect(one.sessions).toEqual({ count: 1, billedMinutes: 90, billedCents: 2931, tableCents: 3750, itemsCents: 0, discountCents: 819, writtenOffCents: 0 });
    for (const s of [one.sessions, two.sessions]) {
      expect(s.tableCents).toBeGreaterThanOrEqual(0);
      expect(s.billedCents).toBeGreaterThanOrEqual(0);
      expect(s.tableCents + s.itemsCents - s.discountCents - s.writtenOffCents).toBe(s.billedCents);
    }
    // Still unpaid on the first day, for the whole amount; on the second it is older money.
    expect(one.unpaid.items.map((r) => [r.id, r.totalCents])).toEqual([[target, 5731]]);
    expect(two.unpaid).toMatchObject({ count: 0, cents: 0 });
    expect(two.outstandingOlder).toEqual({ count: 1, cents: 5731 });
    await markPaid(actor, target, "cash", { cardConfirmed: false }, local("2026-11-21T12:00:00"));
    expect((await getSummary("2026-11-20")).sessions).toEqual(one.sessions);
    expect((await getSummary("2026-11-21")).sessions).toEqual(dayTwoBefore);
  });

  it("a bill closed on the first day put on a discounted one closed on the second", async () => {
    const { actor } = h.staff;
    const source = await run("Table 2", "2026-11-20T10:00:00", "2026-11-20T11:00:00", { water: 1 }); // 2800
    const target = await run("Table 1", "2026-11-21T10:00:00", "2026-11-21T11:30:00", { discount: "D_10" }); // 3750 − 375 = 3375
    const dayOneBefore = (await getSummary("2026-11-20")).sessions;
    await combine(target, source);
    // 10% of 3750 + 2800 = 6550 is $6.55 off: 5895 owed, of which the day's own bill is 3095.
    expect(await getSession(h, target)).toMatchObject({ discount_cents: 655, total_cents: 5895 });
    const one = await getSummary("2026-11-20");
    const two = await getSummary("2026-11-21");
    expect(one.sessions).toEqual(dayOneBefore);
    expect(two.sessions).toEqual({ count: 1, billedMinutes: 90, billedCents: 3095, tableCents: 3750, itemsCents: 0, discountCents: 655, writtenOffCents: 0 });
    for (const s of [one.sessions, two.sessions]) {
      expect(s.tableCents).toBeGreaterThanOrEqual(0);
      expect(s.tableCents + s.itemsCents - s.discountCents - s.writtenOffCents).toBe(s.billedCents);
    }
    expect(one.unpaid).toMatchObject({ count: 0, cents: 0 });
    expect(two.unpaid.items.map((r) => [r.id, r.totalCents])).toEqual([[target, 5895]]);
    await markPaid(actor, target, "card", { cardConfirmed: true }, local("2026-11-21T12:00:00"));
    expect((await getSummary("2026-11-21")).paid.card).toEqual({ count: 1, cents: 5895 });
    expect((await getSummary("2026-11-20")).paid.card).toEqual({ count: 0, cents: 0 });
  });
});

// ---------------------------------------------------------------------------
// C8. In Square
// ---------------------------------------------------------------------------

describe("C8. a bill with others on it in Square", () => {
  beforeEach(async () => {
    await h.sql`update public.catalog_state set table_hire_variation_id = 'VAR_TABLE_HIRE'`;
  });

  /** Table 1 with a Coke and 10% off, with Table 2 (12.5% off) and a counter sale on it. 10% comes off all of it. */
  async function build() {
    const target = await tableBill({ table: "Table 1", minutes: 60, coke: 1, discount: "D_10" }); // 2950 − 295
    const a = await tableBill({ table: "Table 2", minutes: 85, discount: "D_125" }); // 3542 − 443 = 3099
    const b = await counterBill({ chips: 1, custom: 252, opened: at(1) }); // 852
    await combine(target, a);
    await combine(target, b);
    const coke = (await getItems(h, target))[0].id;
    expect(await totalOf(a)).toBe(3099);
    // 10% of the whole 2950 + 3099 + 852 = 6901 is $6.90 (the other bills arrive already discounted: 12.5% on one).
    expect(await totalOf(target)).toBe(6901 - 690);
    return { target, a, b, coke };
  }

  const expectedLines = (target: string, a: string, b: string, coke: string, note: string | null) => [
    { uid: "table", catalogObjectId: "VAR_TABLE_HIRE", name: null, quantity: 1, basePriceCents: 2500, note },
    { uid: coke, catalogObjectId: "VAR_COKE", name: null, quantity: 1, basePriceCents: 450, note: null },
    { uid: `c-${a}`, catalogObjectId: null, name: "Table 2 · 1h 25m", quantity: 1, basePriceCents: 3099, note: null },
    { uid: `c-${b}`, catalogObjectId: null, name: "Counter sale", quantity: 1, basePriceCents: 852, note: null },
  ];

  it("card: the bill's own table hire and items, one discount off the whole, then one ad hoc line for each bill on it, named after it", async () => {
    const { actor } = h.staff;
    const { target, a, b, coke } = await build();
    const total = await totalOf(target);
    expect(await chargeCard(actor, target)).toMatchObject({ kind: "sent", amountCents: total });

    expect(h.gateway.orders).toHaveLength(1);
    const order = h.gateway.orders[0];
    expect(order).toMatchObject({ idempotencyKey: `${target}-o3`, referenceId: target });
    const note = order.lines[0].note;
    expect(note).toMatch(/^Table 1 · .* · with Table 2, Counter sale$/);
    expect(order.lines).toEqual(expectedLines(target, a, b, coke, note));
    expect(order.discount).toEqual({ uid: "discount", name: "Members 10%", amountCents: 690 });
    // What Square is asked to charge is the bill.
    const lines = order.lines.reduce((n, l) => n + l.basePriceCents * l.quantity, 0);
    expect(lines - (order.discount?.amountCents ?? 0)).toBe(total);
    expect(h.gateway.creates[0]).toMatchObject({ amountCents: total, orderId: "ord_1", referenceId: target, note });
    expect(await auditActions(h, target)).not.toContain("checkout.itemise_failed");
    // The bills on it never go to Square on their own.
    expect(h.gateway.orders.every((o) => o.referenceId === target)).toBe(true);
  });

  it("cash: the sale recorded for Square carries the same lines, and goes to Square as that order", async () => {
    const { actor } = h.staff;
    const { target, a, b, coke } = await build();
    const total = await totalOf(target);
    await markPaid(actor, target, "cash", { cardConfirmed: false }, at(100));
    const [rec] = await records(target);
    expect(rec).toMatchObject({ amount_cents: cashDueCents(total), bill_cents: total });
    const stored = rec.order_lines as { lines: { note: string | null }[]; discount: unknown };
    const note = stored.lines[0].note;
    expect(note).toMatch(/ · with Table 2, Counter sale$/);
    expect(stored).toEqual({ lines: expectedLines(target, a, b, coke, note), discount: { uid: "discount", name: "Members 10%", amountCents: 690 } });
    expect(rec.note).toBe(note);

    expect(await pushCashRecords()).toBe(1);
    expect(h.gateway.orders).toHaveLength(1);
    expect(h.gateway.orders[0].lines).toEqual(expectedLines(target, a, b, coke, note));
    expect(h.gateway.orders[0].discount).toEqual({ uid: "discount", name: "Members 10%", amountCents: 690 });
    expect(h.gateway.cashPayments.map((p) => p.amountCents)).toEqual([cashDueCents(total)]);
    expect((await records(target))[0].state).toBe("recorded");
    expect(await audits(h, target, "square.cash_itemise_failed")).toHaveLength(0);
  });

  it("a bill with nothing of its own carries the note on the first line it has", async () => {
    const { actor } = h.staff;
    const empty = (await openCounterSale(actor, at(1))).sessionId;
    const a = await tableBill({ table: "Table 2", minutes: 85 }); // 3542
    const b = await counterBill({ custom: 400, opened: at(2) });
    await combine(empty, a);
    await combine(empty, b);
    expect(await getSession(h, empty)).toMatchObject({ total_cents: 3942, items_cents: 0, discount_cents: 0 });
    await chargeCard(actor, empty);
    const order = h.gateway.orders[0];
    expect(order.lines).toEqual([
      { uid: `c-${a}`, catalogObjectId: null, name: "Table 2 · 1h 25m", quantity: 1, basePriceCents: 3542, note: expect.stringMatching(/^Counter sale · .* · with Table 2, Counter sale$/) },
      { uid: `c-${b}`, catalogObjectId: null, name: "Counter sale", quantity: 1, basePriceCents: 400, note: null },
    ]);
    expect(order.discount ?? null).toBeNull();
    expect(h.gateway.creates[0].amountCents).toBe(3942);
  });

  it("a share of a split bill on it is one line named after it, with no time", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const split = await tableBill({ table: "Table 3", minutes: 60 });
    const [part] = (await splitBill(actor, split, { ways: 2 }, at(61))).partIds;
    await combine(target, part);
    await chargeCard(actor, target);
    expect(h.gateway.orders[0].lines.map((l) => [l.uid, l.name, l.basePriceCents])).toEqual([
      ["table", null, 2500],
      [`c-${part}`, "Table 3 · share", 1250],
    ]);
    expect(h.gateway.creates[0].amountCents).toBe(3750);
  });

  it("a bill that has also been split goes as one line for what is left on it, as any split bill does", async () => {
    const { actor } = h.staff;
    const { target } = await build();
    const total = await totalOf(target);
    const { partIds } = await splitBill(actor, target, { ways: 2 }, at(61));
    const left = await totalOf(target);
    expect(left).toBe(total - Math.floor(total / 2));
    await chargeCard(actor, target);
    const order = h.gateway.orders[0];
    expect(order.lines).toEqual([
      { uid: "split", catalogObjectId: null, name: "Table 1 · 1h 0m · part of a split bill", quantity: 1, basePriceCents: left, note: expect.stringMatching(/ · with Table 2, Counter sale$/) },
    ]);
    expect("discount" in order).toBe(false);
    expect(h.gateway.creates[0]).toMatchObject({ amountCents: left });
    await expectFamilyAddsUp(h, target);
    expect(partIds).toHaveLength(1);
  });

  it("with itemising switched off, the card goes as a plain amount for the whole bill", async () => {
    const { actor } = h.staff;
    await h.sql`update public.settings set itemise_charges = false`;
    const { target } = await build();
    expect(await chargeCard(actor, target)).toMatchObject({ kind: "sent", amountCents: 6211 });
    expect(h.gateway.orders).toHaveLength(0);
  });

  it("the Square POS hand-off is for the whole bill", async () => {
    const { target } = await build();
    const total = await totalOf(target);
    const out = await startCashHandoff(h.staff.actor, target);
    expect(out.amountCents).toBe(cashDueCents(total));
    expect(linkData(out.url).notes).toMatch(/^Table 1 · .* · with Table 2, Counter sale · ref /);
  });
});

// ---------------------------------------------------------------------------
// C9. Stock, members and rewards
// ---------------------------------------------------------------------------

describe("C9. stock", () => {
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await h.sql`update public.products set tracked = true, tracked_since = '2000-01-01' where id = 'VAR_COKE'`;
    h.stock.set("VAR_COKE", 20);
  });
  const moves = (id: string) => h.sql<StockMoveRow[]>`select * from public.stock_moves where session_id = ${id} order by seq`;
  const summary = async (id: string) => (await moves(id)).map((m) => [m.seq, m.kind, m.via, m.state]);
  const held = async () => (await heldStock(h.sql)).get("VAR_COKE") ?? 0;

  it("a bill's items are still held while it waits on another bill; paid with it, they come off stock like any paid bill's", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60, coke: 1 });
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 2 });
    expect(await held()).toBe(3);
    await combine(target, source);
    expect(await held()).toBe(3);
    await uncombine(source);
    expect(await held()).toBe(3);
    await combine(target, source);

    // The card goes through against an itemised order. Square takes the target's Coke itself, but the
    // source's are in the order as one ad hoc line, so the app has to tell Square about those.
    await chargeCard(actor, target);
    const [checkout] = await getCheckouts(h, target);
    await withTx((tx) => applyWebhookCheckout(tx, { id: checkout.id, status: "COMPLETED", referenceId: target, cancelReason: null, amountCents: null }));
    expect(await getSession(h, source)).toMatchObject({ status: "paid", settled_via: "square_webhook" });
    h.stock.set("VAR_COKE", 19); // what Square did by itself for the target's line
    await runStockPass();

    expect(await summary(target)).toEqual([[1, "sale", "square", "done"]]);
    expect(await summary(source)).toEqual([[1, "sale", "app", "done"]]);
    expect((await moves(source))[0].lines).toEqual([{ productId: "VAR_COKE", quantity: 2 }]);
    expect(h.stock.changes).toHaveLength(1);
    expect(h.stock.count("VAR_COKE")).toBe(17);
    expect(await held()).toBe(0);
  });

  it("cash: the bill on it is sent as soon as it is paid; the bill itself waits until Square has the cash sale", async () => {
    const target = await tableBill({ table: "Table 1", minutes: 60, coke: 1 });
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 2 });
    await combine(target, source);
    await markPaid(h.staff.actor, target, "cash", { cardConfirmed: false });
    await runStockPass();
    // The Coke on the bill that was put on it are not in the cash sale's order: nothing to wait for.
    expect(await summary(source)).toEqual([[1, "sale", "app", "done"]]);
    expect(h.stock.changes).toHaveLength(1);
    expect(h.stock.count("VAR_COKE")).toBe(18);
    // The bill's own Coke wait for Square to have the sale, and are still spoken for.
    expect(await moves(target)).toHaveLength(0);
    expect(await held()).toBe(1);
    await pushCashRecords();
    h.stock.set("VAR_COKE", 17);
    await runStockPass();
    expect(await summary(target)).toEqual([[1, "sale", "square", "done"]]);
    expect(h.stock.changes).toHaveLength(1);
    expect(await held()).toBe(0);
  });

  it("a bill that waits on another is not paid, so it takes nothing off stock; one taken off again goes back to its own bill", async () => {
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 2 });
    await combine(target, source);
    await payCard(target);
    await reverse(target);
    await runStockPass();
    expect(await held()).toBe(2);
    expect(await getSession(h, source)).toMatchObject({ status: "combined" });
    expect(h.stock.changes).toHaveLength(0);
  });
});

describe("C9. members and rewards", () => {
  beforeEach(async () => {
    await h.sql`update public.settings set loyalty_on = true`;
  });
  const ledger = (memberId: string) =>
    h.sql<{ kind: string; delta: number; session_id: string | null; staff_id: string | null }[]>`
      select kind, delta, session_id, staff_id from public.loyalty_events where member_id = ${memberId} order by created_at, id`;
  const balance = async (memberId: string) => (await ledger(memberId)).reduce((n, r) => n + r.delta, 0);
  const bank = (memberId: string, visits: number) =>
    adjustMember(h.staff.managerActor, h.staff.manager, memberId, visits, "Carried over from the paper card");

  it("a member on a bill put on another gets their visit when it is paid, and loses it when that payment is reversed", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    const memberId = (await attachMember(actor, source, { phone: "0412 345 678", name: "Sam" })).member.id;
    await combine(target, source);
    expect(await ledger(memberId)).toEqual([]);

    await payCash(target);
    expect(await ledger(memberId)).toEqual([{ kind: "visit", delta: 1, session_id: source, staff_id: actor.staffId }]);
    expect(await getSession(h, source)).toMatchObject({ status: "paid", loyalty_outcome: "visit", loyalty_member_id: memberId });

    await reverse(target);
    expect((await ledger(memberId)).map((r) => [r.kind, r.delta])).toEqual([["visit", 1], ["reverse", -1]]);
    expect(await balance(memberId)).toBe(0);
    expect((await getSession(h, source)).loyalty_outcome).toBeNull();
    expect(await getSession(h, source)).toMatchObject({ status: "combined" });

    // Paid again: counted again, once.
    await payCard(target, 120);
    expect(await balance(memberId)).toBe(1);
  });

  it("a member on the bill that is paid is counted as for any bill, once, and so is a member on each of the bills on it", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    const sam = (await attachMember(actor, target, { phone: "0412 345 678", name: "Sam" })).member.id;
    const jo = (await attachMember(actor, source, { phone: "0412 345 679", name: "Jo" })).member.id;
    await combine(target, source);
    expect(await payCard(target)).toMatchObject({ kind: "paid", loyalty: { outcome: "visit", memberName: "Sam", balance: 1 } });
    expect((await ledger(sam)).map((r) => [r.kind, r.session_id])).toEqual([["visit", target]]);
    expect((await ledger(jo)).map((r) => [r.kind, r.session_id])).toEqual([["visit", source]]);
  });

  it("a reward on a bill put on another is held while it waits, spent when it is paid, and given back when the payment is reversed", async () => {
    const { actor } = h.staff;
    await h.sql`update public.settings set loyalty_visits = 8, loyalty_reward_cents = 2000`;
    const target = await tableBill({ table: "Table 1", minutes: 60 }); // 2500
    const source = await tableBill({ table: "Table 2", minutes: 60 }); // 2500
    const memberId = (await attachMember(actor, source, { phone: "0412 345 678", name: "Sam" })).member.id;
    await bank(memberId, 11);
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(1);
    await useReward(actor, source, { replaceDiscount: false });
    expect(await totalOf(source)).toBe(500);
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(0);

    await combine(target, source);
    expect(await totalOf(target)).toBe(3000);
    // Still spoken for: a bill waiting on another has not spent it, and has not given it up.
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(0);
    expect(await balance(memberId)).toBe(11);

    await payCash(target);
    expect(await getSession(h, source)).toMatchObject({ status: "paid", loyalty_outcome: "redeemed" });
    expect((await ledger(memberId)).map((r) => [r.kind, r.delta, r.session_id])).toEqual([["adjust", 11, null], ["redeem", -8, source]]);
    expect(await balance(memberId)).toBe(3);

    await reverse(target);
    expect(await balance(memberId)).toBe(11);
    expect((await getSession(h, source)).loyalty_outcome).toBeNull();
    expect((await lookupMember("0412345678"))?.rewardsReady).toBe(0);
    // And with the bill taken off, it is the member's reward on an ordinary bill again.
    await uncombine(source);
    expect(await getSession(h, source)).toMatchObject({ status: "awaiting_payment", loyalty_reward: true, total_cents: 500 });
  });

  it("a member can't be removed while their reward is on a bill that is waiting on another bill, because that bill can't be changed", async () => {
    const { actor, managerActor, manager } = h.staff;
    await h.sql`update public.settings set loyalty_visits = 8, loyalty_reward_cents = 2000`;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    const memberId = (await attachMember(actor, source, { phone: "0412 345 678", name: "Sam" })).member.id;
    await bank(memberId, 11);
    await useReward(actor, source, { replaceDiscount: false });
    await combine(target, source);

    // As for any unpaid bill that can't be changed: the 409 names it, and nothing is changed.
    await expect(removeMember(managerActor, manager, memberId, "Asked to be forgotten")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Table 2/) });
    const [m] = await h.sql<{ phone: string | null; name: string; removed_at: Date | null }[]>`
      select phone, name, removed_at from public.loyalty_members where id = ${memberId}`;
    expect(m).toEqual({ phone: "0412345678", name: "Sam", removed_at: null });
    expect(await getSession(h, source)).toMatchObject({ status: "combined", loyalty_member_id: memberId, loyalty_reward: true });
  });

  it("removing a member takes them off a bill that is waiting on another bill when no reward is on it, and the amounts don't move", async () => {
    const { actor, managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    const memberId = (await attachMember(actor, source, { phone: "0412 345 678", name: "Sam" })).member.id;
    await combine(target, source);
    const before = { target: await getSession(h, target), source: await getSession(h, source) };

    await removeMember(managerActor, manager, memberId, "Asked to be forgotten");
    const [m] = await h.sql<{ phone: string | null; name: string }[]>`select phone, name from public.loyalty_members where id = ${memberId}`;
    expect(m).toEqual({ phone: null, name: "Removed" });
    expect(await getSession(h, source)).toMatchObject({
      status: "combined",
      combined_into: target,
      loyalty_member_id: null,
      total_cents: before.source.total_cents,
    });
    expect(await getSession(h, target)).toMatchObject({ total_cents: before.target.total_cents, combined_cents: before.target.combined_cents });
    await expectBillAddsUp(h, target);
    await expectBillAddsUp(h, source);
  });

  it("a member can't be attached to, detached from or given a reward on a bill that is on another bill", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    const memberId = (await attachMember(actor, source, { phone: "0412 345 678", name: "Sam" })).member.id;
    await bank(memberId, 10);
    await combine(target, source);
    await refusedAsCombined(attachMember(actor, source, { phone: "0412 345 679", name: "Jo" }));
    await refusedAsCombined(detachMember(actor, source));
    await refusedAsCombined(useReward(actor, source, { replaceDiscount: false }));
    expect((await getSession(h, source)).loyalty_member_id).toBe(memberId);
    // The bill it is on can have a member.
    await attachMember(actor, target, { phone: "0412 345 679", name: "Jo" });
    expect((await getSession(h, target)).loyalty_member_id).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// C9c. Corners found in review
// ---------------------------------------------------------------------------

describe("C9c. a card completing late, and a bill nothing else can close", () => {
  it("a card request of its own completing after a bill was paid on another is a double payment, never a confirmation", async () => {
    const { actor } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 });
    const source = await tableBill({ table: "Table 2", minutes: 60 });
    // Table 2 was sent to the Terminal and cancelled before it went on Table 1's bill.
    await chargeCard(actor, source);
    const [old] = await getCheckouts(h, source);
    await cancelCheckout(actor, source);
    await combine(target, source);
    // Table 1 is paid on the Terminal for both.
    await chargeCard(actor, target);
    const [mine] = await getCheckouts(h, target);
    await webhookPaid(mine.id, target, 5000);
    expect(await getSession(h, source)).toMatchObject({ status: "paid", settled_method: "card", settled_via: "square_webhook", settled_cents: 0 });

    // The cancelled request for Table 2 goes through after all: the customer has paid $25 twice.
    await webhookPaid(old.id, source, 2500);
    expect(await auditActions(h, source)).not.toContain("payment.confirmed_by_square");
    const [flag] = await audits(h, source, "payment.conflict");
    expect(flag.reason).toMatch(/already paid on the bill it had been put on/);
    expect(flag.after).toMatchObject({ checkout_id: old.id, amount_cents: 2500 });
    // Nothing about either bill's settlement moves: it is for a manager to refund in Square.
    expect(await getSession(h, source)).toMatchObject({ status: "paid", settled_cents: 0, combined_into: target });
    expect(await getSession(h, target)).toMatchObject({ status: "paid", settled_cents: 5000 });
    const today = await getSummary(null);
    expect(today.attention.map((a) => [a.action, a.entityId])).toContainEqual(["payment.conflict", source]);
  });

  it("the usual void still waits for the bills on it to come off, even after a split", async () => {
    const target = await tableBill({ table: "Table 1", minutes: 60 }); // $25
    const source = await tableBill({ table: "Table 2", minutes: 60 }); // $25
    await combine(target, source);
    await splitBill(h.staff.actor, target, { amountCents: 2000 });
    // $30 left, $25 of it brought by Table 2: it can still come off.
    await conflicts(voidSession(h.staff.managerActor, h.staff.manager, target, "Walked out"), /Take them off first/);
    await uncombine(source);
    expect(await voidSession(h.staff.managerActor, h.staff.manager, target, "Walked out")).toEqual({ kind: "voided" });
    expect(await getSession(h, source)).toMatchObject({ status: "awaiting_payment", combined_into: null });
  });

  it("when a paid share has taken more than the bill's own lines, a manager can void what is left, and the bills on it go with it", async () => {
    const { actor, managerActor, manager } = h.staff;
    const target = await tableBill({ table: "Table 1", minutes: 60 }); // $25
    const source = await tableBill({ table: "Table 2", minutes: 60, coke: 1 }); // $29.50
    await combine(target, source);
    const { partIds } = await splitBill(actor, target, { amountCents: 3000 });
    await payCash(partIds[0]);
    // $24.50 left on the bill, less than the $29.50 Table 2 brought: nothing can be taken off or merged back.
    expect(await totalOf(target)).toBe(2450);
    await conflicts(uncombine(source), /less on this bill than has been split off/);
    await expect(mergeBack(actor, partIds[0])).rejects.toBeInstanceOf(TransitionError);

    expect(await voidSession(managerActor, manager, target, "Walked out on the rest")).toEqual({ kind: "voided" });
    expect(await getSession(h, target)).toMatchObject({ status: "void", void_reason: "Walked out on the rest", voided_by: manager.id });
    expect(await getSession(h, source)).toMatchObject({
      status: "void",
      combined_into: target,
      void_reason: "Walked out on the rest",
      voided_by: manager.id,
      settled_cents: null,
    });
    const [carried] = await audits(h, source, "session.void_combined");
    expect(carried).toMatchObject({ approved_by_staff_id: manager.id, reason: "Walked out on the rest" });
    expect(carried.after).toMatchObject({ status: "void", voided_with: target });
    expect((await audits(h, target, "session.void")).at(-1)?.after).toMatchObject({ combined: [source] });
    await expectBillAddsUp(h, target);
    await expectBillAddsUp(h, source);

    // The share that was paid stands; nothing is left to pay, and nothing can be done to either void bill.
    expect(await getSession(h, partIds[0])).toMatchObject({ status: "paid", settled_cents: 3000 });
    expect((await getUnpaid()).sessions).toEqual([]);
    await conflicts(uncombine(source), /isn't on another bill/);
    await expect(combine(target, source)).rejects.toBeInstanceOf(TransitionError);
    // The void bill still shows what was on it, so its lines add up to its total.
    const shown = (await getSessionDetail(target)).session;
    expect(shown.combined.map((c) => [c.id, c.amountCents])).toEqual([[source, 2950]]);
    expect(shown.combinedCents).toBe(2950);

    // The day: only the paid share was billed and collected; both write-offs are listed.
    const day = await getSummary("2026-11-20");
    expect(day.sessions.billedCents).toBe(3000);
    expect(day.unpaid.count).toBe(0);
    const voided = (await getSummary(null)).voids.items.map((v) => v.id).sort();
    expect(voided).toEqual([target, source].sort());
    // Coke on a bill that was written off never comes off Square's stock, as for any void bill.
    expect((await heldStock(h.sql)).get("VAR_COKE") ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// C10. The rules in the database
// ---------------------------------------------------------------------------

describe("C10. what the database refuses", () => {
  /** Two awaiting-payment bills; the first has left its table. */
  async function pair(): Promise<{ a: string; b: string }> {
    const a = await awaitingPayment(h, "Table 1", 60);
    const b = await awaitingPayment(h, "Table 2", 60);
    await releaseTable(h.staff.actor, a);
    return { a, b };
  }
  const refuses = async (statement: string, constraint: RegExp) => {
    const e = await h.rawError(null, statement);
    expect(e.code, e.message).toBe("23514");
    expect(e.message).toMatch(constraint);
  };

  it("a combined bill must say which bill it is on", async () => {
    const { a } = await pair();
    await refuses(`update public.sessions set status = 'combined' where id = '${a}'`, /sessions_combined_has_target/);
  });

  it("only a bill that is combined or paid can point at another", async () => {
    const { a, b } = await pair();
    await refuses(`update public.sessions set combined_into = '${b}' where id = '${a}'`, /sessions_combined_into_status/);
    // Paid, it can.
    await h.raw(null, `update public.sessions set status = 'paid', settled_method = 'cash', settled_via = 'staff', settled_by = (select id from public.staff limit 1), settled_at = now(), settled_cents = 0, combined_into = '${b}' where id = '${a}'`);
    expect((await getSession(h, a)).combined_into).toBe(b);
  });

  it("a bill can't be on itself", async () => {
    const { a } = await pair();
    await refuses(`update public.sessions set status = 'combined', combined_into = '${a}' where id = '${a}'`, /sessions_not_combined_into_itself/);
  });

  it("a combined bill has left its table", async () => {
    const { a, b } = await pair();
    // b is still on its table.
    await refuses(`update public.sessions set status = 'combined', combined_into = '${a}' where id = '${b}'`, /sessions_combined_has_no_table/);
  });

  it("a combined bill was stopped and totalled", async () => {
    const { a } = await pair();
    const { sessionId: running } = await startSession(h.staff.actor, h.tableId("Table 3"), T0);
    await refuses(
      `update public.sessions set status = 'combined', combined_into = '${a}', current_table_id = null where id = '${running}'`,
      /sessions_combined_is_priced/,
    );
  });

  it("one level only: a bill on another can't have bills on it", async () => {
    const { a, b } = await pair();
    await refuses(`update public.sessions set status = 'combined', combined_into = '${b}', combined_cents = 100 where id = '${a}'`, /sessions_combined_is_flat/);
  });

  it("what is combined on a bill can't be negative, and the bill it names has to exist", async () => {
    const { a } = await pair();
    await refuses(`update public.sessions set combined_cents = -1 where id = '${a}'`, /combined_cents/);
    const e = await h.rawError(
      null,
      `update public.sessions set status = 'combined', combined_into = '00000000-0000-4000-8000-0000000000ff' where id = '${a}'`,
    );
    expect(e.code).toBe("23503");
  });

  it("what combineBills writes satisfies all of them, and the new status is in the enum", async () => {
    const { a, b } = await pair();
    await combine(b, a);
    expect(await getSession(h, a)).toMatchObject({ status: "combined", combined_into: b, current_table_id: null });
    const statuses = await h.raw<{ s: string }>(null, `select unnest(enum_range(null::public.session_status))::text as s`);
    expect(statuses.map((r) => r.s)).toContain("combined");
  });
});
