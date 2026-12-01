import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, MANAGER_PIN, STAFF_PIN, type Harness } from "./helpers/harness";

// The route reads the device and staff cookies; give it a jar to read.
const mocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  const hdrs = new Map<string, string>();
  return {
    store,
    hdrs,
    jar: {
      get: (name: string) => (store.has(name) ? { name, value: store.get(name) as string } : undefined),
      has: (name: string) => store.has(name),
      set: (name: string, value: string) => void store.set(name, value),
      delete: (name: string) => void store.delete(name),
    },
    headerBag: { get: (name: string) => hdrs.get(name.toLowerCase()) ?? null },
  };
});
vi.mock("next/headers", () => ({
  cookies: async () => mocks.jar,
  headers: async () => mocks.headerBag,
}));
// `handler` waits on Next's connection(), and some routes schedule work with after(): neither
// exists outside a real request.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
  after: () => undefined,
}));

import { hashPin, login, setDeviceCookie, type Manager } from "@/lib/server/auth";
import { closeDay, getDayCloseState, type CloseDayInput } from "@/lib/server/day-close";
import {
  countFloat,
  DEFAULT_FLOAT_CENTS,
  floorDrawer,
  lastFloatCents,
  loadMovements,
  loadOpens,
  recordMovement,
  sumMovements,
  voidMovement,
  type CountFloatInput,
} from "@/lib/server/drawer";
import { getFloor } from "@/lib/server/queries";
import { refundSession } from "@/lib/server/refunds";
import { markPaid } from "@/lib/server/sessions";
import { pushCashRecords } from "@/lib/server/square-cash";
import type { CashMovementKind } from "@/lib/domain/types";
import { at, audits, awaitingPayment } from "./helpers/util";
import { db } from "@/lib/server/db";

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
  // Stand-in for Supabase's realtime.send: records each broadcast so the tests can count them.
  await h.raw(null, `create schema realtime`);
  await h.raw(null, `create table realtime.sent (id serial primary key, topic text not null, event text not null)`);
  await h.raw(
    null,
    `create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void
     language sql as $$ insert into realtime.sent (topic, event) values (topic, event) $$`,
  );
});
afterAll(async () => {
  await h?.close();
});

const syd = (iso: string) => new Date(`${iso}+11:00`);
/** Freezes only Date. The database clock follows it, so now() in an insert is the frozen time too. */
const freeze = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(syd(iso));
};

beforeEach(async () => {
  await h.reset();
  mocks.store.clear();
  mocks.hdrs.clear();
  // Business day 2026-11-20 (06:00 -> 06:00 Sydney) is the day running now.
  freeze("2026-11-20T22:00:00");
});
afterEach(() => {
  vi.useRealTimers();
});

const DAY = "2026-11-20";
const A = () => h.staff.actor;
const MGR = () => h.staff.manager;

const rejects = (p: Promise<unknown>, match: Record<string, unknown>) => expect(p).rejects.toMatchObject(match);
const count = (over: Partial<CountFloatInput> = {}, manager: Manager | null = null, actor = A()) =>
  countFloat(actor, manager, { date: null, floatCents: 20_000, ...over });
const recount = (over: Partial<CountFloatInput> = {}) => count({ floatCents: 17_500, reason: "Counted it again", ...over }, MGR());
const move = (kind: CashMovementKind, amountCents: number, reason = "Change for the till", id: string = randomUUID(), actor = A()) =>
  recordMovement(actor, { id, kind, amountCents, reason });
const close = (over: Partial<CloseDayInput> = {}, manager: Manager | null = null) =>
  closeDay(A(), manager, { date: null, floatCents: 20_000, countedCashCents: 20_000, ...over });

const state = (date: string | null = null) => getDayCloseState(date);
const openRows = () =>
  h.sql<{ id: string; business_date: string; seq: number; opened_by: string; approved_by: string | null; float_cents: number; note: string | null; reason: string | null }[]>`
    select id, business_date::text, seq, opened_by, approved_by, float_cents, note, reason from public.day_opens order by business_date, seq`;
const moveRows = () =>
  h.sql<{ id: string; kind: string; amount_cents: number; reason: string; created_by: string; voided_at: Date | null; void_reason: string | null }[]>`
    select id, kind, amount_cents, reason, created_by, voided_at, void_reason from public.cash_movements order by at, id`;
const closeRows = () =>
  h.sql<{ id: string; seq: number; day_open_id: string | null; paid_in_cents: number; paid_out_cents: number; float_cents: number; expected_cash_cents: number; variance_cents: number }[]>`
    select id, seq, day_open_id, paid_in_cents, paid_out_cents, float_cents, expected_cash_cents, variance_cents from public.day_closes order by business_date, seq`;
const auditCount = async (action: string) =>
  (await h.sql<{ n: number }[]>`select count(*)::int as n from public.audit_log where action = ${action}`)[0].n;
const broadcasts = async () => (await h.raw<{ n: number }>(null, `select count(*)::int as n from realtime.sent`))[0]?.n ?? 0;

/** A table bill for `minutes` (60 = $25.00) paid in cash. */
async function cashBill(table = "Table 1", minutes = 60): Promise<string> {
  const id = await awaitingPayment(h, table, minutes);
  await markPaid(A(), id, "cash", { cardConfirmed: false }, at(minutes + 1));
  return id;
}
/** Refunds happen "now" by the database's clock; put it inside the business day under test. */
async function refund(id: string, cents: number): Promise<void> {
  await refundSession(A(), MGR(), id, "Customer left early", cents);
  await h.raw(null, `update public.refunds set created_at = '${at(90).toISOString()}' where session_id = '${id}'`);
}

// ---------------------------------------------------------------------------
// Counting the float
// ---------------------------------------------------------------------------

describe("counting the float", () => {
  it("any staff member can make the first count of the day running now, with no manager and no reason", async () => {
    const { open } = await count({ floatCents: 15_000, note: "  all in tens  " });
    expect(open).toMatchObject({
      businessDate: DAY,
      seq: 1,
      openedByName: "Sam Staff",
      approvedByName: null,
      deviceLabel: "Counter",
      floatCents: 15_000,
      note: "all in tens",
      reason: null,
    });
    expect(open.openedAt).toBe(syd("2026-11-20T22:00:00").toISOString());
    expect(await openRows()).toMatchObject([{ business_date: DAY, seq: 1, opened_by: A().staffId, approved_by: null, float_cents: 15_000, reason: null }]);
  });

  it("a reason sent with a first count is not kept, and a manager's PIN there is not recorded as an approver", async () => {
    const { open } = await count({ reason: "not needed" }, MGR());
    expect(open).toMatchObject({ seq: 1, approvedByName: null, reason: null });
    expect((await openRows())[0]).toMatchObject({ approved_by: null, reason: null });
  });

  it("an explicit date equal to today is the same day as no date", async () => {
    const { open } = await count({ date: DAY });
    expect(open.businessDate).toBe(DAY);
  });

  it("before 06:00 the day running is still yesterday's", async () => {
    freeze("2026-11-21T02:00:00");
    expect((await count()).open.businessDate).toBe(DAY);
    expect((await floorDrawer(db())).businessDate).toBe(DAY);
  });

  it("floorDrawer flips opened once the day has been counted, and only for that day", async () => {
    expect(await floorDrawer(db())).toEqual({ businessDate: DAY, opened: false, suggestedFloatCents: 20_000 });
    await count({ floatCents: 15_000 });
    expect(await floorDrawer(db())).toEqual({ businessDate: DAY, opened: true, suggestedFloatCents: 15_000 });
    freeze("2026-11-21T10:00:00"); // a new business day
    expect(await floorDrawer(db())).toEqual({ businessDate: "2026-11-21", opened: false, suggestedFloatCents: 15_000 });
  });

  it("the floor carries the same drawer", async () => {
    expect((await getFloor()).drawer).toEqual({ businessDate: DAY, opened: false, suggestedFloatCents: 20_000 });
    await count({ floatCents: 12_500 });
    expect((await getFloor()).drawer).toEqual({ businessDate: DAY, opened: true, suggestedFloatCents: 12_500 });
  });

  it("suggests $200 until a float has been counted or closed, then the latest of either", async () => {
    expect(DEFAULT_FLOAT_CENTS).toBe(20_000);
    expect(await lastFloatCents(db())).toBe(20_000);
    await count({ floatCents: 15_000 });
    expect(await lastFloatCents(db())).toBe(15_000);

    freeze("2026-11-20T23:00:00");
    await close({ floatCents: 15_000, countedCashCents: 15_000 }); // the day was opened: it closes on that float
    expect(await lastFloatCents(db())).toBe(15_000);

    // A day that was never opened closes on a typed float; that is the latest float now.
    freeze("2026-11-22T10:00:00");
    await close({ date: "2026-11-21", floatCents: 12_500, countedCashCents: 12_500, reason: "Closed late" }, MGR());
    expect(await lastFloatCents(db())).toBe(12_500);

    // ...and a count made after that close is the latest again.
    freeze("2026-11-22T11:00:00");
    await count({ floatCents: 17_500 });
    expect(await lastFloatCents(db())).toBe(17_500);
  });

  it("a recount is the latest count too (not the first)", async () => {
    await count({ floatCents: 15_000 });
    freeze("2026-11-20T22:30:00");
    await recount({ floatCents: 17_500 });
    expect(await lastFloatCents(db())).toBe(17_500);
  });

  it("amounts must be whole cents from $0 to $100,000 ending in 0 or 5, in words staff can act on", async () => {
    for (const bad of [-5, -1, 0.5, 200.5, Number.NaN, Number.POSITIVE_INFINITY, 10_000_005]) {
      await rejects(count({ floatCents: bad }), { status: 400, message: expect.stringMatching(/dollar amount/) });
    }
    for (const bad of [1, 3, 20_001, 20_002, 20_004, 20_006, 20_009]) {
      await rejects(count({ floatCents: bad }), { status: 400, message: expect.stringMatching(/0 or 5 cents/) });
    }
    expect(await openRows()).toHaveLength(0);
    expect(await auditCount("drawer.open")).toBe(0);
  });

  it("the limits themselves are allowed: $0 and $100,000", async () => {
    expect((await count({ floatCents: 0 })).open.floatCents).toBe(0);
    freeze("2026-11-21T10:00:00");
    expect((await count({ floatCents: 10_000_000 })).open.floatCents).toBe(10_000_000);
  });

  it("a note is trimmed, empty is nothing, 500 is the limit (refused past it, not cut)", async () => {
    await rejects(count({ note: "x".repeat(501) }), { status: 400, message: expect.stringMatching(/500 characters/) });
    await rejects(count({ note: `  ${"x".repeat(501)}  ` }), { status: 400 });
    expect(await openRows()).toHaveLength(0);
    expect((await count({ note: "   " })).open.note).toBeNull();
    freeze("2026-11-21T10:00:00");
    expect((await count({ note: "x".repeat(500) })).open.note).toHaveLength(500);
    freeze("2026-11-22T10:00:00");
    expect((await count({ note: `  ${"y".repeat(500)}  ` })).open.note).toHaveLength(500); // the limit is on the trimmed note
  });

  it("a date that isn't a real date is refused", async () => {
    for (const date of ["2026-02-31", "2026-13-01", "20-11-2026", "2026-11-2", "yesterday"]) {
      await rejects(count({ date }), { status: 400, message: expect.stringMatching(/YYYY-MM-DD/) });
    }
    expect(await openRows()).toHaveLength(0);
  });

  it("two iPads counting at once: one count, the other is a repeat of it or is refused", async () => {
    const [a, b] = await Promise.all([count({ floatCents: 20_000 }), count({ floatCents: 20_000 })]);
    expect(a.open.id).toBe(b.open.id);
    expect(await openRows()).toHaveLength(1);
    expect(await auditCount("drawer.open")).toBe(1);

    await h.reset();
    freeze("2026-11-20T22:00:00");
    const results = await Promise.allSettled([count({ floatCents: 20_000 }), count({ floatCents: 15_000 })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409, code: "already_open" });
    expect(await openRows()).toHaveLength(1);
  });

  it("audits drawer.open with the float; the note is the reason", async () => {
    await count({ floatCents: 15_000, note: "tens and fives" });
    const [row] = await audits(h, DAY, "drawer.open");
    expect(row).toMatchObject({
      actor_staff_id: A().staffId,
      approved_by_staff_id: null,
      device_label: "Counter",
      entity: "day",
      entity_id: DAY,
      reason: "tens and fives",
      before: null,
      after: { seq: 1, float_cents: 15_000 },
    });
  });

  it("the count and its audit row are one transaction: if the audit row can't be written, there is no count", async () => {
    await h.raw(
      null,
      `create function public.test_refuse_drawer_audit() returns trigger language plpgsql as $$
       begin if new.action like 'drawer.%' then raise exception 'audit refused'; end if; return new; end $$`,
    );
    await h.raw(null, `create trigger test_refuse_drawer_audit before insert on public.audit_log for each row execute function public.test_refuse_drawer_audit()`);
    try {
      await expect(count()).rejects.toThrow(/audit refused/);
      await expect(move("out", 500)).rejects.toThrow(/audit refused/);
      expect(await openRows()).toHaveLength(0);
      expect(await moveRows()).toHaveLength(0);
    } finally {
      await h.raw(null, `drop trigger test_refuse_drawer_audit on public.audit_log`);
      await h.raw(null, `drop function public.test_refuse_drawer_audit()`);
    }
    await expect(count()).resolves.toBeTruthy();
    expect(await openRows()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Recounting
// ---------------------------------------------------------------------------

describe("recounting the float", () => {
  it("without a manager it is refused (409 already_open) and says what was counted", async () => {
    await count({ floatCents: 20_000 });
    freeze("2026-11-20T22:30:00");
    const err = await count({ floatCents: 15_000, reason: "Miscounted" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, code: "already_open" });
    expect((err as Error).message).toMatch(/\$200\.00/);
    expect((err as Error).message).toMatch(/manager can recount/);
    expect(await openRows()).toHaveLength(1);
    expect(await auditCount("drawer.recount")).toBe(0);
  });

  it("with a manager it needs a real reason (3+ characters once trimmed)", async () => {
    await count();
    for (const reason of [undefined, null, "", "   ", "ab", "  ab  "]) {
      await rejects(count({ floatCents: 15_000, reason }, MGR()), { status: 400, message: expect.stringMatching(/why/) });
    }
    await rejects(count({ floatCents: 15_000, reason: "x".repeat(501) }, MGR()), { status: 400 });
    expect(await openRows()).toHaveLength(1);
  });

  it("with manager and reason it adds seq 2 with the approver; the first is untouched and the latest stands", async () => {
    const first = (await count({ floatCents: 20_000, note: "first" })).open;
    freeze("2026-11-20T22:30:00");
    const second = (await count({ floatCents: 17_500, reason: "  Found a bag of coin  ", note: "second" }, MGR())).open;
    expect(second).toMatchObject({ seq: 2, floatCents: 17_500, approvedByName: "Mia Manager", reason: "Found a bag of coin", openedByName: "Sam Staff", note: "second" });

    const opens = await loadOpens(db(), DAY);
    expect(opens.map((o) => o.seq)).toEqual([2, 1]); // newest first
    expect(opens[1]).toEqual(first);
    expect((await openRows()).map((r) => [r.seq, r.approved_by, r.reason])).toEqual([
      [1, null, null],
      [2, MGR().id, "Found a bag of coin"],
    ]);

    // The latest stands: the screen and the close use it.
    const s = await state();
    expect(s.opening).toEqual(second);
    expect(s.suggestedFloatCents).toBe(17_500);
    freeze("2026-11-20T22:45:00");
    const third = (await recount({ floatCents: 17_000, reason: "And once more" })).open;
    expect(third.seq).toBe(3);
    expect((await state()).opening?.floatCents).toBe(17_000);
  });

  it("audits drawer.recount with the manager, the reason and the count it follows", async () => {
    await count({ floatCents: 20_000 });
    freeze("2026-11-20T22:30:00");
    await count({ floatCents: 17_500, reason: "Found a bag of coin" }, MGR());
    expect(await auditCount("drawer.open")).toBe(1);
    const [row] = await audits(h, DAY, "drawer.recount");
    expect(row).toMatchObject({
      actor_staff_id: A().staffId,
      approved_by_staff_id: MGR().id,
      entity: "day",
      entity_id: DAY,
      reason: "Found a bag of coin",
      before: { seq: 1, float_cents: 20_000 },
      after: { seq: 2, float_cents: 17_500 },
    });
  });

  it("the same first count sent again within 2 minutes by the same staff member returns the same row and writes nothing", async () => {
    const first = await count({ floatCents: 15_000, note: "tens" });
    freeze("2026-11-20T22:01:59");
    const again = await count({ floatCents: 15_000, note: "tens" });
    expect(again.open).toEqual(first.open);
    expect(await openRows()).toHaveLength(1);
    expect(await auditCount("drawer.open")).toBe(1);
    expect(await auditCount("drawer.recount")).toBe(0);
    // the note is compared as it is stored, so a padded note is the same note
    expect((await count({ floatCents: 15_000, note: "  tens " })).open.id).toBe(first.open.id);
  });

  it("is a repeat for under two minutes, and not after", async () => {
    await count();
    freeze("2026-11-20T22:02:01");
    await rejects(count(), { status: 409, code: "already_open" });
    expect(await openRows()).toHaveLength(1);
  });

  it("is a repeat only if the amount and the note are the same, and it is the same staff member", async () => {
    await count({ floatCents: 20_000, note: "a" });
    freeze("2026-11-20T22:00:30");
    await rejects(count({ floatCents: 20_005, note: "a" }), { status: 409, code: "already_open" });
    await rejects(count({ floatCents: 20_000, note: "b" }), { status: 409, code: "already_open" });
    await rejects(count({ floatCents: 20_000 }), { status: 409, code: "already_open" });
    await rejects(count({ floatCents: 20_000, note: "a" }, null, h.staff.managerActor), { status: 409, code: "already_open" });
    expect(await openRows()).toHaveLength(1);
    expect(await auditCount("drawer.open")).toBe(1);
  });

  it("a different amount without a PIN is refused even right after the first count", async () => {
    await count({ floatCents: 20_000 });
    await rejects(count({ floatCents: 15_000 }), { status: 409, code: "already_open" });
    expect((await openRows()).map((r) => r.float_cents)).toEqual([20_000]);
  });

  it("a repeat is never made of a recount without the manager's PIN: only seq 1 is answered with itself", async () => {
    await count({ floatCents: 20_000 });
    freeze("2026-11-20T22:10:00");
    await recount({ floatCents: 17_500 });
    freeze("2026-11-20T22:10:30");
    await rejects(count({ floatCents: 17_500 }), { status: 409, code: "already_open" });
    expect(await openRows()).toHaveLength(2);
  });

  it("a recount sent again within 2 minutes with the PIN, the same amount, note and reason returns the same row and writes nothing", async () => {
    await count({ floatCents: 20_000 });
    freeze("2026-11-20T22:10:00");
    const first = await count({ floatCents: 17_500, note: "n", reason: "Counted again" }, MGR());
    freeze("2026-11-20T22:11:59");
    const again = await count({ floatCents: 17_500, note: "n", reason: "  Counted again " }, MGR());
    expect(again.open).toEqual(first.open);
    expect(await openRows()).toHaveLength(2);
    expect(await auditCount("drawer.recount")).toBe(1);
    expect(await auditCount("drawer.open")).toBe(1);
  });

  it("a recount with a different reason, amount or note, by someone else, or after 2 minutes, is a new count", async () => {
    await count({ floatCents: 20_000 });
    freeze("2026-11-20T22:10:00");
    await count({ floatCents: 17_500, reason: "Counted again" }, MGR());
    freeze("2026-11-20T22:10:30");
    expect((await count({ floatCents: 17_500, reason: "A different reason" }, MGR())).open.seq).toBe(3);
    expect((await count({ floatCents: 17_000, reason: "A different reason" }, MGR())).open.seq).toBe(4);
    expect((await count({ floatCents: 17_000, reason: "A different reason", note: "new note" }, MGR())).open.seq).toBe(5);
    expect((await count({ floatCents: 17_000, reason: "A different reason", note: "new note" }, MGR(), h.staff.managerActor)).open.seq).toBe(6);
    freeze("2026-11-20T22:13:00");
    expect((await count({ floatCents: 17_000, reason: "A different reason", note: "new note" }, MGR(), h.staff.managerActor)).open.seq).toBe(7);
    expect(await openRows()).toHaveLength(7);
    expect(await auditCount("drawer.recount")).toBe(6);
  });

  it("a first count's repeat with a PIN is not a recount repeat: seq 1 sent with a PIN needs a reason to be recounted", async () => {
    await count({ floatCents: 20_000 });
    await rejects(count({ floatCents: 20_000 }, MGR()), { status: 400 });
    expect(await openRows()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Past days
// ---------------------------------------------------------------------------

describe("counting a day other than the one running now", () => {
  it("a day that is over and was never opened can't be opened (409 cant_open), even by a manager", async () => {
    freeze("2026-11-21T10:00:00");
    await rejects(count({ date: DAY }), { status: 409, code: "cant_open" });
    await rejects(count({ date: DAY, reason: "Forgot" }, MGR()), { status: 409, code: "cant_open" });
    await rejects(count({ date: "2026-01-01" }), { status: 409, code: "cant_open" });
    expect(await openRows()).toHaveLength(0);
    expect(await auditCount("drawer.open")).toBe(0);
    expect(await auditCount("drawer.recount")).toBe(0);
    try {
      await count({ date: DAY });
    } catch (e) {
      expect((e as Error).message).toMatch(/Type the float when you close it/);
    }
  });

  it("a future date is refused (400), including the day that hasn't started yet at 02:00", async () => {
    await rejects(count({ date: "2026-11-21" }), { status: 400, message: expect.stringMatching(/hasn't started/) });
    await rejects(count({ date: "2099-01-01" }), { status: 400 });
    freeze("2026-11-21T02:00:00"); // still the 20th's business day
    await rejects(count({ date: "2026-11-21" }), { status: 400 });
    expect(await openRows()).toHaveLength(0);
  });

  it("a past day that was opened can be recounted by a manager with a reason, and not by staff alone", async () => {
    await count({ floatCents: 20_000 });
    freeze("2026-11-21T10:00:00");
    await rejects(count({ date: DAY, floatCents: 15_000, reason: "Miscounted" }), { status: 409, code: "already_open" });
    await rejects(count({ date: DAY, floatCents: 15_000 }, MGR()), { status: 400 });
    const { open } = await count({ date: DAY, floatCents: 15_000, reason: "Miscounted" }, MGR());
    expect(open).toMatchObject({ businessDate: DAY, seq: 2, floatCents: 15_000, approvedByName: "Mia Manager", reason: "Miscounted" });
    // the day running now is its own day, and still unopened
    expect((await floorDrawer(db())).opened).toBe(false);
    expect((await state(DAY)).opening?.floatCents).toBe(15_000);
    const [row] = await audits(h, DAY, "drawer.recount");
    expect(row).toMatchObject({ approved_by_staff_id: MGR().id, before: { seq: 1, float_cents: 20_000 }, after: { seq: 2, float_cents: 15_000 } });
  });
});

// ---------------------------------------------------------------------------
// Paid in and paid out
// ---------------------------------------------------------------------------

describe("paid in and paid out", () => {
  it("records with a trimmed reason, who and where, now", async () => {
    const id = randomUUID();
    const { movement } = await move("out", 2_550, "  Milk and ice  ", id);
    expect(movement).toEqual({
      id,
      kind: "out",
      amountCents: 2_550,
      reason: "Milk and ice",
      at: syd("2026-11-20T22:00:00").toISOString(),
      byName: "Sam Staff",
      deviceLabel: "Counter",
      voided: null,
    });
    expect(await moveRows()).toMatchObject([{ id, kind: "out", amount_cents: 2_550, reason: "Milk and ice", created_by: A().staffId, voided_at: null }]);
  });

  it("amounts are 5c steps from $0.05 to $10,000, in words staff can act on", async () => {
    for (const bad of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_005, 2_000_000]) {
      await rejects(move("in", bad), { status: 400, message: expect.stringMatching(/\$0\.05 to \$10000\.00/) });
    }
    for (const bad of [1, 3, 7, 12, 1_001, 99_999]) {
      await rejects(move("out", bad), { status: 400 });
    }
    for (const bad of [6, 10_003, 5_009]) {
      await rejects(move("out", bad), { status: 400, message: expect.stringMatching(/5c steps/) });
    }
    expect(await moveRows()).toHaveLength(0);
    expect(await auditCount("drawer.paid_in")).toBe(0);
    expect(await auditCount("drawer.paid_out")).toBe(0);
    // the limits themselves
    expect((await move("in", 5)).movement.amountCents).toBe(5);
    expect((await move("out", 1_000_000)).movement.amountCents).toBe(1_000_000);
  });

  it("the kind has to be in or out", async () => {
    for (const kind of ["", "IN", "both", "paid_in"] as unknown as CashMovementKind[]) {
      await rejects(move(kind, 500), { status: 400, message: expect.stringMatching(/in or out/) });
    }
    expect(await moveRows()).toHaveLength(0);
  });

  it("the reason is 3 to 200 characters once trimmed, refused (not cut) outside that", async () => {
    for (const reason of ["", "  ", "ab", "  ab  "]) {
      await rejects(move("in", 500, reason), { status: 400 });
    }
    await rejects(move("out", 500, "x".repeat(201)), { status: 400, message: expect.stringMatching(/200 characters/) });
    await rejects(move("out", 500, `  ${"x".repeat(201)}  `), { status: 400 });
    expect(await moveRows()).toHaveLength(0);
    expect((await move("in", 500, "abc")).movement.reason).toBe("abc");
    expect((await move("in", 500, `  ${"x".repeat(200)}  `)).movement.reason).toHaveLength(200);
  });

  it("asks what the cash is for or was taken for, by kind", async () => {
    await rejects(move("in", 500, "x"), { message: expect.stringMatching(/what the cash is for/) });
    await rejects(move("out", 500, "x"), { message: expect.stringMatching(/what the cash was taken for/) });
  });

  it("audits drawer.paid_in and drawer.paid_out with the reason and the amount", async () => {
    const a = (await move("in", 5_000, "Owner topped up the float")).movement;
    const b = (await move("out", 1_250, "Window cleaner")).movement;
    expect(await audits(h, a.id)).toHaveLength(1);
    const [paidIn] = await audits(h, a.id, "drawer.paid_in");
    expect(paidIn).toMatchObject({
      actor_staff_id: A().staffId,
      approved_by_staff_id: null,
      device_label: "Counter",
      entity: "cash_movement",
      reason: "Owner topped up the float",
      before: null,
      after: { kind: "in", amount_cents: 5_000 },
    });
    const [paidOut] = await audits(h, b.id, "drawer.paid_out");
    expect(paidOut).toMatchObject({ entity: "cash_movement", reason: "Window cleaner", after: { kind: "out", amount_cents: 1_250 } });
    expect(await auditCount("drawer.paid_in")).toBe(1);
    expect(await auditCount("drawer.paid_out")).toBe(1);
  });

  it("is idempotent by the entry's id: the same entry again is the same row and one audit entry", async () => {
    const id = randomUUID();
    const first = await move("out", 1_000, "Taxi fare", id);
    freeze("2026-11-20T23:30:00"); // however late the retry comes
    const again = await move("out", 1_000, "Taxi fare", id);
    expect(again.movement).toEqual(first.movement);
    expect(await moveRows()).toHaveLength(1);
    expect(await auditCount("drawer.paid_out")).toBe(1);
    // padded reason is the same reason
    expect((await move("out", 1_000, "  Taxi fare ", id)).movement.id).toBe(id);
    expect(await moveRows()).toHaveLength(1);
  });

  it("the same id with different details is refused (409) and changes nothing", async () => {
    const id = randomUUID();
    await move("out", 1_000, "Taxi fare", id);
    await rejects(move("out", 1_005, "Taxi fare", id), { status: 409, code: "conflict" });
    await rejects(move("out", 1_000, "Taxi fare back", id), { status: 409, code: "conflict" });
    await rejects(move("in", 1_000, "Taxi fare", id), { status: 409, code: "conflict" });
    await rejects(move("out", 1_000, "Taxi fare", id, h.staff.managerActor), { status: 409, code: "conflict" });
    expect(await moveRows()).toMatchObject([{ id, kind: "out", amount_cents: 1_000, reason: "Taxi fare", created_by: A().staffId }]);
    expect(await auditCount("drawer.paid_out")).toBe(1);
    expect(await auditCount("drawer.paid_in")).toBe(0);
  });

  it("two entries sent at once under one id make one row", async () => {
    const id = randomUUID();
    const [a, b] = await Promise.all([move("in", 500, "Float top up", id), move("in", 500, "Float top up", id)]);
    expect(a.movement.id).toBe(b.movement.id);
    expect(await moveRows()).toHaveLength(1);
    expect(await auditCount("drawer.paid_in")).toBe(1);
  });

  it("is not tied to an opened day: paid in and out work before the float is counted", async () => {
    expect((await floorDrawer(db())).opened).toBe(false);
    await move("out", 500);
    expect((await state()).paidOutCents).toBe(500);
  });

  it("sumMovements counts what stands: voided entries are left out", () => {
    const m = (kind: CashMovementKind, amountCents: number, voided = false) => ({
      id: randomUUID(),
      kind,
      amountCents,
      reason: "x",
      at: "2026-11-20T00:00:00.000Z",
      byName: "S",
      deviceLabel: null,
      voided: voided ? { at: "2026-11-20T00:01:00.000Z", byName: "S", approvedByName: "M", reason: "mistake" } : null,
    });
    expect(sumMovements([])).toEqual({ paidInCents: 0, paidOutCents: 0 });
    expect(sumMovements([m("in", 5_000), m("in", 500, true), m("out", 1_000), m("out", 250), m("out", 9_999, true)])).toEqual({ paidInCents: 5_000, paidOutCents: 1_250 });
  });
});

// ---------------------------------------------------------------------------
// Voiding
// ---------------------------------------------------------------------------

describe("voiding a paid in or out", () => {
  it("a manager voids it with a reason: it stays listed with the void filled and stops counting", async () => {
    const keep = (await move("out", 1_000, "Keep this one")).movement;
    freeze("2026-11-20T22:05:00");
    const mistake = (await move("out", 5_000, "Typed the wrong amount")).movement;
    freeze("2026-11-20T22:10:00");
    const { movement } = await voidMovement(A(), MGR(), mistake.id, "  Meant to type $50.00 less  ");
    expect(movement).toEqual({
      ...mistake,
      voided: { at: syd("2026-11-20T22:10:00").toISOString(), byName: "Sam Staff", approvedByName: "Mia Manager", reason: "Meant to type $50.00 less" },
    });

    const s = await state();
    expect(s.movements.map((m) => m.id)).toEqual([keep.id, mistake.id]); // still listed
    expect(s.movements[1].voided).toMatchObject({ reason: "Meant to type $50.00 less" });
    expect(s.movements[0].voided).toBeNull();
    expect([s.paidInCents, s.paidOutCents]).toEqual([0, 1_000]);
    expect(s.cashMovementCents).toBe(-1_000);
    expect(await moveRows()).toMatchObject([
      { id: keep.id, voided_at: null },
      { id: mistake.id, amount_cents: 5_000, reason: "Typed the wrong amount", voided_at: expect.any(Date), void_reason: "Meant to type $50.00 less" },
    ]);
  });

  it("voiding a paid in takes it out of paid in", async () => {
    const a = (await move("in", 4_000, "Top up")).movement;
    await move("in", 500, "Coin roll");
    await voidMovement(A(), MGR(), a.id, "Entered twice");
    const s = await state();
    expect([s.paidInCents, s.paidOutCents, s.cashMovementCents]).toEqual([500, 0, 500]);
  });

  it("needs a reason (3+ characters once trimmed, 500 at most) and writes nothing without one", async () => {
    const { movement } = await move("out", 500);
    for (const reason of ["", "  ", "ab", "  ab  "]) {
      await rejects(voidMovement(A(), MGR(), movement.id, reason), { status: 400, message: expect.stringMatching(/why/) });
    }
    await rejects(voidMovement(A(), MGR(), movement.id, "x".repeat(501)), { status: 400 });
    expect((await moveRows())[0].voided_at).toBeNull();
    expect(await auditCount("drawer.void")).toBe(0);
    await expect(voidMovement(A(), MGR(), movement.id, "x".repeat(500))).resolves.toBeTruthy();
  });

  it("voiding twice is a 409 and keeps the first void", async () => {
    const { movement } = await move("out", 500);
    await voidMovement(A(), MGR(), movement.id, "First reason");
    await rejects(voidMovement(A(), MGR(), movement.id, "Second reason"), { status: 409, code: "conflict", message: expect.stringMatching(/already been voided/) });
    expect((await moveRows())[0].void_reason).toBe("First reason");
    expect(await auditCount("drawer.void")).toBe(1);
  });

  it("two managers voiding at once: one void", async () => {
    const { movement } = await move("out", 500);
    const results = await Promise.allSettled([voidMovement(A(), MGR(), movement.id, "Reason one"), voidMovement(A(), MGR(), movement.id, "Reason two")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
    expect(await auditCount("drawer.void")).toBe(1);
  });

  it("an entry that isn't there is a 404", async () => {
    await rejects(voidMovement(A(), MGR(), randomUUID(), "No such entry"), { status: 404 });
    expect(await auditCount("drawer.void")).toBe(0);
  });

  it("audits drawer.void with the manager who approved it, the reason and what it was", async () => {
    const { movement } = await move("out", 1_250, "Window cleaner");
    await voidMovement(A(), MGR(), movement.id, "Paid by card instead");
    const [row] = await audits(h, movement.id, "drawer.void");
    expect(row).toMatchObject({
      actor_staff_id: A().staffId,
      approved_by_staff_id: MGR().id,
      device_label: "Counter",
      entity: "cash_movement",
      reason: "Paid by card instead",
      before: { kind: "out", amount_cents: 1_250, reason: "Window cleaner" },
    });
    expect(await auditCount("drawer.paid_out")).toBe(1); // the original entry's audit is still there
  });

  it("a voided entry's id can't be used to record it again with other details", async () => {
    const id = randomUUID();
    await move("out", 500, "Taxi", id);
    await voidMovement(A(), MGR(), id, "Mistake");
    // the same entry sent again (a late retry) answers with the row, still voided: it does not come back to life
    const again = await move("out", 500, "Taxi", id);
    expect(again.movement.voided).toMatchObject({ reason: "Mistake" });
    expect((await state()).paidOutCents).toBe(0);
    expect(await moveRows()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------

describe("POST /api/drawer", () => {
  interface Answer {
    status: number;
    body: Record<string, unknown> & { error?: { code: string; message: string } };
  }

  async function post(body: unknown): Promise<Answer> {
    const { POST } = await import("@/app/api/drawer/route");
    const res = await POST(
      new Request("https://example.test/api/drawer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Answer["body"] };
  }

  /** Enrols this "iPad" and logs the plain staff member in on it. */
  async function signIn(): Promise<void> {
    await h.sql`update public.staff set pin_hash = ${await hashPin(STAFF_PIN)} where id = ${A().staffId}`;
    await h.sql`update public.staff set pin_hash = ${await hashPin(MANAGER_PIN)} where id = ${MGR().id}`;
    const [d] = await h.sql<{ id: string; label: string }[]>`insert into public.devices (label) values ('Counter') returning id, label`;
    await setDeviceCookie(d.id, d.label);
    await login(A().staffId, STAFF_PIN);
  }

  it("nothing works without a logged-in staff member", async () => {
    expect((await post({ op: "open", floatCents: 20_000 })).status).toBe(401);
    expect((await post({ op: "move", id: randomUUID(), kind: "in", amountCents: 500, reason: "Top up" })).status).toBe(401);
    expect((await post({ op: "void", id: randomUUID(), managerPin: MANAGER_PIN, reason: "Mistake" })).status).toBe(401);
    expect(await openRows()).toHaveLength(0);
    expect(await moveRows()).toHaveLength(0);
  });

  it("open: the first count needs no PIN; a recount without one is 409 already_open and answers in words", async () => {
    await signIn();
    const first = await post({ op: "open", floatCents: 15_000, note: "tens" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ open: { seq: 1, floatCents: 15_000, note: "tens", openedByName: "Sam Staff" } });
    const refused = await post({ op: "open", floatCents: 10_000 });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "already_open" } } });
    expect(refused.body.error?.message).toMatch(/\$150\.00/);
    expect(await openRows()).toHaveLength(1);
  });

  it("open: a recount with the manager's PIN and a reason works; a wrong PIN is refused before anything is written", async () => {
    await signIn();
    await post({ op: "open", floatCents: 15_000 });
    for (const managerPin of ["9999", STAFF_PIN]) {
      const r = await post({ op: "open", floatCents: 10_000, managerPin, reason: "Miscounted" });
      expect(r.status, managerPin).toBe(403);
    }
    expect(await openRows()).toHaveLength(1);
    const noReason = await post({ op: "open", floatCents: 10_000, managerPin: MANAGER_PIN });
    expect(noReason.status).toBe(400);
    const ok = await post({ op: "open", floatCents: 10_000, managerPin: MANAGER_PIN, reason: "Miscounted" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ open: { seq: 2, floatCents: 10_000, approvedByName: "Mia Manager", reason: "Miscounted" } });
  });

  it("open: a wrong PIN on a first count is refused too, since a PIN that is sent is always checked", async () => {
    await signIn();
    expect((await post({ op: "open", floatCents: 15_000, managerPin: "9999" })).status).toBe(403);
    expect(await openRows()).toHaveLength(0);
  });

  it("open: the amount's range and the 5c rule come back as a 400 with a readable message", async () => {
    await signIn();
    const a = await post({ op: "open", floatCents: 20_003 });
    expect(a).toMatchObject({ status: 400, body: { error: { message: expect.stringMatching(/0 or 5 cents/) } } });
    const b = await post({ op: "open", floatCents: -5 });
    expect(b).toMatchObject({ status: 400, body: { error: { message: expect.stringMatching(/dollar amount/) } } });
    expect((await post({ op: "open", floatCents: "200" })).status).toBe(400); // shape
    expect((await post({ op: "open" })).status).toBe(400);
    expect((await post({ op: "nope" })).status).toBe(400);
    expect(await openRows()).toHaveLength(0);
  });

  it("open: a date can be sent, and a future one is a 400", async () => {
    await signIn();
    expect((await post({ op: "open", floatCents: 20_000, date: "2026-11-21" })).status).toBe(400);
    expect((await post({ op: "open", floatCents: 20_000, date: DAY })).status).toBe(200);
  });

  it("move: records, and the same entry sent again is the same row", async () => {
    await signIn();
    const id = randomUUID();
    const body = { op: "move", id, kind: "out", amountCents: 1_250, reason: "Window cleaner" };
    const first = await post(body);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ movement: { id, kind: "out", amountCents: 1_250, voided: null } });
    expect((await post(body)).body).toEqual(first.body);
    expect(await moveRows()).toHaveLength(1);
    expect(await post({ ...body, amountCents: 1_255 })).toMatchObject({ status: 409 });
    expect(await post({ ...body, id: "not-a-uuid" })).toMatchObject({ status: 400 });
    expect(await post({ ...body, id: randomUUID(), kind: "sideways" })).toMatchObject({ status: 400 });
    expect(await post({ ...body, id: randomUUID(), amountCents: 1_253 })).toMatchObject({ status: 400, body: { error: { message: expect.stringMatching(/5c steps/) } } });
    expect(await moveRows()).toHaveLength(1);
  });

  it("void: needs a manager's PIN. Missing, wrong or a staff PIN is refused and the entry is not voided", async () => {
    await signIn();
    const id = randomUUID();
    await post({ op: "move", id, kind: "out", amountCents: 500, reason: "Taxi fare" });

    expect((await post({ op: "void", id, reason: "Mistake" })).status).toBe(400); // no PIN at all
    expect((await post({ op: "void", id, managerPin: "9999", reason: "Mistake" })).status).toBe(403);
    expect((await post({ op: "void", id, managerPin: STAFF_PIN, reason: "Mistake" })).status).toBe(403);
    expect((await post({ op: "void", id, managerPin: "12", reason: "Mistake" })).status).toBe(400);
    expect((await moveRows())[0].voided_at).toBeNull();
    expect(await auditCount("drawer.void")).toBe(0);
  });

  it("void: with the right PIN and a reason it voids; without a reason it is a 400; twice is a 409", async () => {
    await signIn();
    const id = randomUUID();
    await post({ op: "move", id, kind: "in", amountCents: 500, reason: "Coin roll" });
    expect((await post({ op: "void", id, managerPin: MANAGER_PIN, reason: "" })).status).toBe(400);
    expect((await post({ op: "void", id, managerPin: MANAGER_PIN, reason: "ab" })).status).toBe(400);
    expect((await moveRows())[0].voided_at).toBeNull();

    const ok = await post({ op: "void", id, managerPin: MANAGER_PIN, reason: "Entered twice" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ movement: { id, voided: { byName: "Sam Staff", approvedByName: "Mia Manager", reason: "Entered twice" } } });
    expect(await post({ op: "void", id, managerPin: MANAGER_PIN, reason: "Again" })).toMatchObject({ status: 409 });
    expect(await post({ op: "void", id: randomUUID(), managerPin: MANAGER_PIN, reason: "No such entry" })).toMatchObject({ status: 404 });
    const [row] = await audits(h, id, "drawer.void");
    expect(row).toMatchObject({ actor_staff_id: A().staffId, approved_by_staff_id: MGR().id });
  });
});

// ---------------------------------------------------------------------------
// End of day
// ---------------------------------------------------------------------------

describe("the End of day screen's state", () => {
  it("an unopened day running now: no opening, can be opened, nothing to recount", async () => {
    const s = await state();
    expect(s).toMatchObject({
      opening: null,
      opens: [],
      openNeedsManager: false,
      canOpen: true,
      movements: [],
      paidInCents: 0,
      paidOutCents: 0,
      cashMovementCents: 0,
      suggestedFloatCents: 20_000,
    });
  });

  it("an opened day: the latest count is the opening, opens are newest first, and a recount needs a manager", async () => {
    const first = (await count({ floatCents: 20_000 })).open;
    freeze("2026-11-20T22:30:00");
    const second = (await recount({ floatCents: 17_500 })).open;
    const s = await state();
    expect(s.opening).toEqual(second);
    expect(s.opens).toEqual([second, first]);
    expect(s).toMatchObject({ openNeedsManager: true, canOpen: true, suggestedFloatCents: 17_500 });
  });

  it("an earlier day: can't be opened if it never was, can be recounted if it was", async () => {
    await count({ floatCents: 15_000 });
    freeze("2026-11-21T10:00:00");
    expect(await state(DAY)).toMatchObject({ canOpen: true, openNeedsManager: true, opening: { floatCents: 15_000 }, isCurrent: false });
    expect(await state("2026-11-19")).toMatchObject({ canOpen: false, openNeedsManager: false, opening: null, opens: [] });
    expect(await state("2026-11-21")).toMatchObject({ canOpen: true, openNeedsManager: false, opening: null, isCurrent: true });
    expect(await state(null)).toMatchObject({ businessDate: "2026-11-21", opening: null });
  });

  it("each day has its own opening", async () => {
    await count({ floatCents: 15_000 });
    freeze("2026-11-21T10:00:00");
    await count({ floatCents: 10_000 });
    expect((await state(DAY)).opening?.floatCents).toBe(15_000);
    expect((await state("2026-11-21")).opening?.floatCents).toBe(10_000);
    expect((await openRows()).map((r) => `${r.business_date}#${r.seq}`)).toEqual([`${DAY}#1`, "2026-11-21#1"]);
  });

  it("the suggested float is the opening, else this day's latest close, else the last float anywhere", async () => {
    expect((await state()).suggestedFloatCents).toBe(20_000);
    await close({ floatCents: 12_500, countedCashCents: 12_500 }); // not opened: typed float
    expect((await state()).suggestedFloatCents).toBe(12_500);
    freeze("2026-11-20T22:30:00");
    await count({ floatCents: 15_000 });
    expect((await state()).suggestedFloatCents).toBe(15_000); // the count made since wins over the typed close
  });

  it("movements are oldest first with voided ones included, and paid in / out leave voided ones out", async () => {
    const a = (await move("out", 1_000, "First")).movement;
    freeze("2026-11-20T22:10:00");
    const b = (await move("in", 4_000, "Second")).movement;
    freeze("2026-11-20T22:20:00");
    const c = (await move("out", 250, "Third")).movement;
    freeze("2026-11-20T22:30:00");
    await voidMovement(A(), MGR(), a.id, "Entered by mistake");

    const s = await state();
    expect(s.movements.map((m) => m.id)).toEqual([a.id, b.id, c.id]);
    expect(s.movements[0].voided).not.toBeNull();
    expect([s.paidInCents, s.paidOutCents]).toEqual([4_000, 250]);
    expect(s.cashMovementCents).toBe(4_000 - 250);
  });

  it("cashMovementCents = cash taken - cash refunded + paid in - paid out", async () => {
    const cash = await cashBill("Table 1", 60); // +2500
    await cashBill("Table 2", 120); // +5000
    await pushCashRecords();
    await refund(cash, 1_000); // -1000
    await move("in", 3_000, "Owner top up");
    await move("out", 1_250, "Window cleaner");
    const gone = (await move("out", 9_000, "Entered wrong")).movement;
    await voidMovement(A(), MGR(), gone.id, "Entered wrong");

    const s = await state();
    expect(s.totals).toMatchObject({ cashCents: 7_500, refundCashCents: 1_000 });
    expect([s.paidInCents, s.paidOutCents]).toEqual([3_000, 1_250]);
    expect(s.cashMovementCents).toBe(7_500 - 1_000 + 3_000 - 1_250);
  });

  it("paid in and out belong to the business day they were made in: [from, to) in the shop's time", async () => {
    const before = (await moveAt("2026-11-20T05:59:59", "out", 100, "Late the night before")).id;
    const first = (await moveAt("2026-11-20T06:00:00", "out", 200, "Opening minute")).id;
    const last = (await moveAt("2026-11-21T05:59:59", "in", 300, "Last second")).id;
    const next = (await moveAt("2026-11-21T06:00:00", "in", 400, "Next day")).id;
    freeze("2026-11-21T10:00:00");

    const ids = async (d: string) => (await state(d)).movements.map((m) => m.id);
    expect(await ids("2026-11-19")).toEqual([before]);
    expect(await ids(DAY)).toEqual([first, last]);
    expect(await ids("2026-11-21")).toEqual([next]);
    expect(await state(DAY)).toMatchObject({ paidInCents: 300, paidOutCents: 200, cashMovementCents: 100 });
    expect(await state("2026-11-21")).toMatchObject({ paidInCents: 400, paidOutCents: 0, cashMovementCents: 400 });
    // and the same through the loader the screen uses
    const s = await state(DAY);
    expect((await loadMovements(db(), new Date(s.from), new Date(s.to))).map((m) => m.id)).toEqual([first, last]);
  });

  async function moveAt(iso: string, kind: CashMovementKind, cents: number, reason: string) {
    freeze(iso);
    return (await move(kind, cents, reason)).movement;
  }
});

// ---------------------------------------------------------------------------
// Closing against the drawer
// ---------------------------------------------------------------------------

describe("closing a day that was opened", () => {
  it("uses the opening float: expected = float + cash + paid in - paid out, and variance = counted - expected", async () => {
    await count({ floatCents: 15_000 });
    await cashBill(); // +2500
    await move("in", 3_000, "Owner top up");
    await move("out", 1_000, "Taxi");
    const { close: c } = await close({ floatCents: 15_000, countedCashCents: 19_400 }); // expected 15000 + 2500 + 3000 - 1000 = 19500
    expect(c).toMatchObject({ floatCents: 15_000, paidInCents: 3_000, paidOutCents: 1_000, expectedCashCents: 19_500, countedCashCents: 19_400, varianceCents: -100 });
  });

  it("a different float is refused (409 float_changed) and writes nothing; the opening float closes", async () => {
    await count({ floatCents: 15_000 });
    for (const floatCents of [20_000, 14_995, 0]) {
      await rejects(close({ floatCents }), { status: 409, code: "float_changed", message: expect.stringMatching(/recounted/) });
    }
    expect(await closeRows()).toHaveLength(0);
    expect(await auditCount("day.close")).toBe(0);
    await expect(close({ floatCents: 15_000, countedCashCents: 15_000 })).resolves.toBeTruthy();
  });

  it("a recount while the screen was open: the old float is refused, the recounted one closes and is what is kept", async () => {
    await count({ floatCents: 20_000 });
    const shown = await state(); // the screen loaded here with a float of $200
    freeze("2026-11-20T22:30:00");
    await recount({ floatCents: 17_500 });
    await rejects(close({ floatCents: shown.opening?.floatCents, countedCashCents: 20_000 }), { status: 409, code: "float_changed" });
    const { close: c } = await close({ floatCents: 17_500, countedCashCents: 17_500 });
    expect(c).toMatchObject({ floatCents: 17_500, expectedCashCents: 17_500, varianceCents: 0 });
    const [row] = await closeRows();
    expect(row.day_open_id).toBe((await state()).opening?.id); // the seq 2 count, not the first
    expect(row.day_open_id).not.toBe(shown.opening?.id);
  });

  it("keeps the float count, paid in and paid out on the row, and they read back", async () => {
    const opened = (await count({ floatCents: 15_000 })).open;
    await move("in", 3_000, "Owner top up");
    await move("in", 500, "Coin roll");
    await move("out", 1_000, "Taxi");
    const gone = (await move("out", 7_000, "Wrong amount")).movement;
    await voidMovement(A(), MGR(), gone.id, "Wrong amount");
    freeze("2026-11-20T23:00:00");
    const { close: c } = await close({ floatCents: 15_000, countedCashCents: 17_500 });
    expect(c).toMatchObject({
      floatCents: 15_000,
      floatCounted: { at: opened.openedAt, byName: "Sam Staff" },
      paidInCents: 3_500,
      paidOutCents: 1_000,
      expectedCashCents: 17_500,
      varianceCents: 0,
    });
    expect(await closeRows()).toMatchObject([{ seq: 1, day_open_id: opened.id, paid_in_cents: 3_500, paid_out_cents: 1_000, float_cents: 15_000, expected_cash_cents: 17_500, variance_cents: 0 }]);
    // the same through the state and the history
    expect((await state()).closes[0]).toEqual(c);
  });

  it("the close's audit row carries paid in and paid out", async () => {
    await count({ floatCents: 15_000 });
    await move("in", 3_000, "Owner top up");
    await move("out", 1_000, "Taxi");
    await close({ floatCents: 15_000, countedCashCents: 17_000 });
    const [row] = await audits(h, DAY, "day.close");
    expect(row.after).toMatchObject({ float_cents: 15_000, paid_in_cents: 3_000, paid_out_cents: 1_000, expected_cash_cents: 17_000, variance_cents: 0 });
  });

  it("a second close uses the opening too, and a manager can close it again", async () => {
    await count({ floatCents: 15_000 });
    await close({ floatCents: 15_000, countedCashCents: 15_000 });
    await rejects(close({ floatCents: 20_000, countedCashCents: 15_050, reason: "Recount" }, MGR()), { status: 409, code: "float_changed" });
    const again = await close({ floatCents: 15_000, countedCashCents: 15_050, reason: "Recount" }, MGR());
    expect(again.close).toMatchObject({ seq: 2, floatCents: 15_000, floatCounted: { byName: "Sam Staff" } });
    expect((await closeRows()).map((r) => r.day_open_id)).toHaveLength(2);
    expect(new Set((await closeRows()).map((r) => r.day_open_id)).size).toBe(1);
  });

  it("an earlier day that was opened closes against its own float, not today's", async () => {
    await count({ floatCents: 15_000 });
    freeze("2026-11-21T10:00:00");
    await count({ floatCents: 10_000 });
    await rejects(close({ date: DAY, floatCents: 10_000 }), { status: 409, code: "float_changed" });
    const { close: c } = await close({ date: DAY, floatCents: 15_000, countedCashCents: 15_000 });
    expect(c).toMatchObject({ businessDate: DAY, floatCents: 15_000, expectedCashCents: 15_000 });
  });

  it("paid in and out are those of the day closed, not of another", async () => {
    await count({ floatCents: 15_000 });
    await move("out", 1_000, "Taxi");
    freeze("2026-11-21T10:00:00");
    await move("out", 400, "Milk");
    const { close: c } = await close({ date: DAY, floatCents: 15_000, countedCashCents: 14_000 });
    expect(c).toMatchObject({ paidOutCents: 1_000, expectedCashCents: 14_000 });
  });

  it("the cash movement the screen showed: a paid out made while counting is caught (409 day_changed) and nothing is written", async () => {
    await count({ floatCents: 15_000 });
    await move("in", 1_000, "Top up");
    const shown = await state();
    expect(shown.cashMovementCents).toBe(1_000);
    await move("out", 500, "Taxi");
    await rejects(close({ floatCents: 15_000, expectedCashMovementCents: shown.cashMovementCents }), { status: 409, code: "day_changed" });
    expect(await closeRows()).toHaveLength(0);
    await expect(close({ floatCents: 15_000, expectedCashMovementCents: 500, countedCashCents: 15_500 })).resolves.toBeTruthy();
  });

  it("a movement voided while counting is caught the same way", async () => {
    await count({ floatCents: 15_000 });
    const { movement } = await move("out", 500, "Taxi");
    const shown = await state();
    expect(shown.cashMovementCents).toBe(-500);
    await voidMovement(A(), MGR(), movement.id, "Entered by mistake");
    await rejects(close({ floatCents: 15_000, expectedCashMovementCents: shown.cashMovementCents }), { status: 409, code: "day_changed" });
    expect(await closeRows()).toHaveLength(0);
  });
});

describe("closing a day that was never opened", () => {
  it("still closes with a typed float (backward compatible): no float count on the close", async () => {
    await move("out", 1_000, "Taxi");
    const { close: c } = await close({ floatCents: 20_000, countedCashCents: 19_000 });
    expect(c).toMatchObject({ floatCents: 20_000, floatCounted: null, paidInCents: 0, paidOutCents: 1_000, expectedCashCents: 19_000, varianceCents: 0 });
    expect(await closeRows()).toMatchObject([{ day_open_id: null, paid_in_cents: 0, paid_out_cents: 1_000 }]);
  });

  it("a float of $0 can be typed, and an empty day closes with zero paid in and out", async () => {
    const { close: c } = await close({ floatCents: 0, countedCashCents: 0 });
    expect(c).toMatchObject({ floatCents: 0, floatCounted: null, paidInCents: 0, paidOutCents: 0, expectedCashCents: 0, varianceCents: 0 });
  });

  it("an older day that was never opened closes on a typed float, with a manager", async () => {
    freeze("2026-11-23T10:00:00");
    const { close: c } = await close({ date: DAY, floatCents: 20_000, countedCashCents: 20_000, reason: "Forgot to close" }, MGR());
    expect(c).toMatchObject({ businessDate: DAY, floatCounted: null, floatCents: 20_000 });
  });

  it("a day counted after it was closed on a typed float moves the day (the float is now the count's)", async () => {
    await close({ floatCents: 20_000, countedCashCents: 20_000 });
    expect((await state()).changedSinceClose).toBe(false);
    freeze("2026-11-20T22:30:00");
    await count({ floatCents: 15_000 });
    expect((await state()).changedSinceClose).toBe(true);
    // closing on the old typed float is now refused: it has to be on the counted float
    await rejects(close({ floatCents: 20_000, countedCashCents: 20_000, reason: "Again" }, MGR()), { status: 409, code: "float_changed" });
    const { close: c } = await close({ floatCents: 15_000, countedCashCents: 15_000, reason: "Again" }, MGR());
    expect(c).toMatchObject({ seq: 2, floatCents: 15_000, floatCounted: { byName: "Sam Staff" } });
    expect((await state()).changedSinceClose).toBe(false);
  });
});

describe("changedSinceClose follows the drawer", () => {
  beforeEach(async () => {
    await count({ floatCents: 15_000 });
    await move("out", 1_000, "Taxi");
    freeze("2026-11-20T22:30:00");
    await close({ floatCents: 15_000, countedCashCents: 14_000 });
    expect((await state()).changedSinceClose).toBe(false);
    freeze("2026-11-20T23:00:00"); // well past the retry window
  });

  it("a paid out after the close flips it, and closing again settles it", async () => {
    await move("out", 500, "Milk");
    expect((await state()).changedSinceClose).toBe(true);
    await close({ floatCents: 15_000, countedCashCents: 13_500, reason: "Milk was bought after" }, MGR());
    expect((await state()).changedSinceClose).toBe(false);
  });

  it("a paid in after the close flips it", async () => {
    await move("in", 500, "Coin roll");
    expect((await state()).changedSinceClose).toBe(true);
  });

  it("a void after the close flips it", async () => {
    const [{ id }] = await moveRows();
    await voidMovement(A(), MGR(), id, "Was entered by mistake");
    const s = await state();
    expect([s.paidOutCents, s.changedSinceClose]).toEqual([0, true]);
    expect(s.closes[0].paidOutCents).toBe(1_000); // the close kept what it was
  });

  it("a float recount after the close flips it", async () => {
    await recount({ floatCents: 17_500 });
    expect((await state()).changedSinceClose).toBe(true);
  });

  it("a paid out and a void that cancel out in the sums leave it settled", async () => {
    const { movement } = await move("out", 500, "Milk");
    await voidMovement(A(), MGR(), movement.id, "Changed my mind");
    expect((await state()).changedSinceClose).toBe(false);
  });

  it("a recount to the same amount moves no money, so it doesn't flip it", async () => {
    await recount({ floatCents: 15_000 });
    expect((await state()).changedSinceClose).toBe(false);
  });
});

describe("the same close sent twice, with the drawer", () => {
  it("is still a repeat when nothing in the drawer moved: the close already made, no second row", async () => {
    await count({ floatCents: 15_000 });
    await move("out", 1_000, "Taxi");
    const first = await close({ floatCents: 15_000, countedCashCents: 14_000, note: "ok" });
    freeze("2026-11-20T22:01:00");
    const again = await close({ floatCents: 15_000, countedCashCents: 14_000, note: "ok" });
    expect(again.close).toEqual(first.close);
    expect(await closeRows()).toHaveLength(1);
    expect(await auditCount("day.close")).toBe(1);
  });

  it("is not a repeat once a paid out was made in between: refused for staff, a new close for a manager", async () => {
    await count({ floatCents: 15_000 });
    const first = await close({ floatCents: 15_000, countedCashCents: 15_000 });
    freeze("2026-11-20T22:00:30");
    await move("out", 500, "Milk");
    await rejects(close({ floatCents: 15_000, countedCashCents: 15_000 }), { status: 409, code: "already_closed" });
    expect(await closeRows()).toHaveLength(1);

    const second = await close({ floatCents: 15_000, countedCashCents: 15_000, reason: "Milk was bought after" }, MGR());
    expect(second.close.id).not.toBe(first.close.id);
    expect(second.close).toMatchObject({ seq: 2, paidOutCents: 500, expectedCashCents: 14_500, varianceCents: 500 });
    expect(await closeRows()).toHaveLength(2);
  });

  it("is not a repeat once a paid in was made in between", async () => {
    await count({ floatCents: 15_000 });
    await close({ floatCents: 15_000, countedCashCents: 15_000 });
    await move("in", 500, "Coin roll");
    await rejects(close({ floatCents: 15_000, countedCashCents: 15_000 }), { status: 409, code: "already_closed" });
    const second = await close({ floatCents: 15_000, countedCashCents: 15_000, reason: "Coin roll came late" }, MGR());
    expect(second.close).toMatchObject({ seq: 2, paidInCents: 500 });
  });

  it("is not a repeat once a paid out was voided in between", async () => {
    await count({ floatCents: 15_000 });
    const { movement } = await move("out", 500, "Milk");
    await close({ floatCents: 15_000, countedCashCents: 14_500 });
    await voidMovement(A(), MGR(), movement.id, "Entered by mistake");
    await rejects(close({ floatCents: 15_000, countedCashCents: 14_500 }), { status: 409, code: "already_closed" });
    expect(await closeRows()).toHaveLength(1);
    const second = await close({ floatCents: 15_000, countedCashCents: 15_000, reason: "Milk was voided" }, MGR());
    expect(second.close).toMatchObject({ seq: 2, paidOutCents: 0, expectedCashCents: 15_000, varianceCents: 0 });
  });

  it("a movement made on another day doesn't stop a repeat", async () => {
    await count({ floatCents: 15_000 });
    const first = await close({ floatCents: 15_000, countedCashCents: 15_000 });
    freeze("2026-11-20T22:00:30");
    // a movement stamped on the next business day (test setup as the owner: nothing is back-dated by the app)
    await h.raw(null, `set session_replication_role = replica`);
    await h.raw(null, `insert into public.cash_movements (id, kind, amount_cents, reason, created_by, at) values ('${randomUUID()}', 'out', 500, 'Next day', '${A().staffId}', '2026-11-21T10:00:00+11:00')`);
    await h.raw(null, `set session_replication_role = origin`);
    const again = await close({ floatCents: 15_000, countedCashCents: 15_000 });
    expect(again.close.id).toBe(first.close.id);
  });
});

// ---------------------------------------------------------------------------
// The broadcast
// ---------------------------------------------------------------------------

describe("the floor broadcast", () => {
  it("day_opens has the floor-broadcast trigger and cash_movements deliberately has none", async () => {
    const rows = await h.raw<{ t: string }>(
      null,
      `select c.relname as t from pg_trigger g join pg_class c on c.oid = g.tgrelid join pg_proc p on p.oid = g.tgfoid
       where p.proname = 'broadcast_floor_change' and not g.tgisinternal`,
    );
    const withTrigger = rows.map((r) => r.t);
    expect(withTrigger).toContain("day_opens");
    expect(withTrigger).not.toContain("cash_movements");
  });

  it("counting the float broadcasts, so every iPad stops asking for the count; paid in/out and reads don't", async () => {
    const start = await broadcasts();
    await floorDrawer(db());
    await getFloor();
    expect(await broadcasts()).toBe(start);

    await count({ floatCents: 15_000 });
    const afterOpen = await broadcasts();
    expect(afterOpen).toBeGreaterThan(start);

    const { movement } = await move("out", 500, "Taxi");
    await voidMovement(A(), MGR(), movement.id, "Entered by mistake");
    expect(await broadcasts()).toBe(afterOpen);

    freeze("2026-11-20T22:30:00");
    await recount({ floatCents: 17_500 });
    expect(await broadcasts()).toBeGreaterThan(afterOpen);
  });

  it("a refused count broadcasts nothing", async () => {
    await count();
    const before = await broadcasts();
    await rejects(count({ floatCents: 15_000 }), { status: 409 });
    await rejects(count({ floatCents: 3 }), { status: 400 });
    expect(await broadcasts()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// The tables themselves
// ---------------------------------------------------------------------------

describe("day_opens is append-only and locked down", () => {
  const openId = async () => (await openRows())[0].id;
  const row = (over: Record<string, string | number | null> = {}) => {
    const v = {
      business_date: "'2026-01-01'",
      seq: 1,
      opened_by: `'${A().staffId}'`,
      approved_by: "null",
      float_cents: 20_000,
      note: "null",
      reason: "null",
      ...over,
    };
    return `insert into public.day_opens (${Object.keys(v).join(", ")}) values (${Object.values(v).join(", ")})`;
  };

  it("cannot be updated, deleted or truncated by the app's role", async () => {
    await count();
    const id = await openId();
    for (const sql of [
      `update public.day_opens set float_cents = 0 where id = '${id}'`,
      `update public.day_opens set note = 'x'`,
      `delete from public.day_opens where id = '${id}'`,
      `delete from public.day_opens`,
      `truncate public.day_opens`,
    ]) {
      await expect(h.rawError("timer_app", sql), sql).resolves.toMatchObject({ code: "42501" });
    }
    expect(await openRows()).toMatchObject([{ float_cents: 20_000, note: null }]);
  });

  it("cannot be updated, deleted or truncated even by the table's owner (the trigger, not just the grants)", async () => {
    await count();
    const id = await openId();
    const cases: [string, RegExp][] = [
      [`update public.day_opens set float_cents = 0 where id = '${id}'`, /UPDATE on public\.day_opens is not permitted/],
      [`update public.day_opens set opened_by = '${MGR().id}'`, /UPDATE on public\.day_opens is not permitted/],
      [`delete from public.day_opens where id = '${id}'`, /DELETE on public\.day_opens is not permitted/],
      // day_closes now references day_opens, so Postgres refuses a truncate before the trigger is reached.
      [`truncate public.day_opens`, /TRUNCATE on public\.day_opens is not permitted|cannot truncate a table referenced in a foreign key/],
    ];
    for (const [sql, message] of cases) {
      const e = await h.rawError(null, sql);
      expect(e.message, sql).toMatch(message);
      if (!sql.startsWith("truncate")) expect(e.code).toBe("42501");
    }
    expect(await openRows()).toMatchObject([{ float_cents: 20_000 }]);
  });

  it("supabase's other roles can neither read nor write it, and service_role cannot change it", async () => {
    await count();
    const id = await openId();
    for (const role of ["anon", "authenticated"]) {
      for (const sql of [`select * from public.day_opens`, row(), `update public.day_opens set note = 'x'`, `delete from public.day_opens`]) {
        await expect(h.rawError(role, sql), `${role}: ${sql}`).resolves.toMatchObject({ code: "42501" });
      }
    }
    for (const sql of [`update public.day_opens set note = 'x' where id = '${id}'`, `delete from public.day_opens`, `truncate public.day_opens`]) {
      await expect(h.rawError("service_role", sql), sql).resolves.toMatchObject({ code: "42501" });
    }
  });

  it("row level security is on, with a select and an insert policy for timer_app and nothing else", async () => {
    const [t] = await h.raw<{ relrowsecurity: boolean }>(null, `select relrowsecurity from pg_class where oid = 'public.day_opens'::regclass`);
    expect(t.relrowsecurity).toBe(true);
    const policies = await h.raw<{ cmd: string; roles: string }>(null, `select cmd, roles::text from pg_policies where tablename = 'day_opens' order by cmd`);
    expect(policies.map((p) => [p.cmd, p.roles])).toEqual([
      ["INSERT", "{timer_app}"],
      ["SELECT", "{timer_app}"],
    ]);
  });

  it("the checks: a recount needs an approver and a reason; the float is a 5c step from $0 to $100,000; (date, seq) is unique", async () => {
    const bad = (sql: string) => expect(h.rawError(null, sql));
    await bad(row({ seq: 2 })).resolves.toMatchObject({ code: "23514", message: expect.stringMatching(/day_opens_recount_is_approved/) });
    await bad(row({ seq: 2, approved_by: `'${MGR().id}'` })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ seq: 2, reason: "'because'" })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ seq: 2, approved_by: `'${MGR().id}'`, reason: "'ab'" })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ seq: 0 })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ float_cents: -5 })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ float_cents: 10_000_005 })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ float_cents: 20_003 })).resolves.toMatchObject({ code: "23514" });
    await bad(row({ note: `'${"x".repeat(501)}'` })).resolves.toMatchObject({ code: "23514" });
    await h.raw(null, row({ seq: 1 }));
    await bad(row({ seq: 1 })).resolves.toMatchObject({ code: "23505" });
    await h.raw(null, row({ seq: 2, approved_by: `'${MGR().id}'`, reason: "'because'" }));
    expect(await openRows()).toHaveLength(2);
  });

  it("the staff who counted a float can't be deleted out from under the record", async () => {
    await count();
    await expect(h.rawError(null, `delete from public.staff where id = '${A().staffId}'`)).resolves.toMatchObject({ code: expect.stringMatching(/^23503|42501$/) });
  });
});

describe("cash_movements is append-only and locked down", () => {
  const first = async () => (await moveRows())[0];
  const insert = (over: Record<string, string | number | null> = {}) => {
    const v = { id: `'${randomUUID()}'`, kind: "'out'", amount_cents: 500, reason: "'Taxi fare'", created_by: `'${A().staffId}'`, ...over };
    return `insert into public.cash_movements (${Object.keys(v).join(", ")}) values (${Object.values(v).join(", ")})`;
  };
  const voidSql = (id: string) =>
    `update public.cash_movements set voided_at = now(), voided_by = '${A().staffId}', void_approved_by = '${MGR().id}', void_reason = 'Entered by mistake' where id = '${id}'`;

  it("cannot be deleted or truncated by the app's role", async () => {
    await move("out", 500);
    const { id } = await first();
    for (const sql of [`delete from public.cash_movements where id = '${id}'`, `delete from public.cash_movements`, `truncate public.cash_movements`]) {
      await expect(h.rawError("timer_app", sql), sql).resolves.toMatchObject({ code: "42501" });
    }
    expect(await moveRows()).toHaveLength(1);
  });

  it("cannot be deleted or truncated even by the table's owner (the trigger, not just the grants)", async () => {
    await move("out", 500);
    const { id } = await first();
    for (const [sql, message] of [
      [`delete from public.cash_movements where id = '${id}'`, /DELETE on public\.cash_movements is not permitted/],
      [`truncate public.cash_movements`, /TRUNCATE on public\.cash_movements is not permitted/],
    ] as [string, RegExp][]) {
      const e = await h.rawError(null, sql);
      expect(e.message, sql).toMatch(message);
      expect(e.code).toBe("42501");
    }
    expect(await moveRows()).toHaveLength(1);
  });

  it("the app's role can't change an amount, kind, reason, time, author or device (not even to the same value's neighbour)", async () => {
    await move("out", 500, "Taxi fare");
    const { id } = await first();
    for (const sql of [
      `update public.cash_movements set amount_cents = 5 where id = '${id}'`,
      `update public.cash_movements set kind = 'in' where id = '${id}'`,
      `update public.cash_movements set reason = 'Something else' where id = '${id}'`,
      `update public.cash_movements set at = at + interval '1 day' where id = '${id}'`,
      `update public.cash_movements set created_by = '${MGR().id}' where id = '${id}'`,
      `update public.cash_movements set device_label = 'Other' where id = '${id}'`,
      `update public.cash_movements set amount_cents = 5`,
    ]) {
      await expect(h.rawError("timer_app", sql), sql).resolves.toMatchObject({ code: "42501" });
    }
    expect(await first()).toMatchObject({ kind: "out", amount_cents: 500, reason: "Taxi fare", voided_at: null });
  });

  it("not even the owner can: the trigger refuses a changed amount, kind, reason, time, author, id or device", async () => {
    await move("out", 500, "Taxi fare");
    const { id } = await first();
    for (const set of [
      `amount_cents = 5`,
      `kind = 'in'`,
      `reason = 'Something else'`,
      `at = at + interval '1 day'`,
      `created_by = '${MGR().id}'`,
      `device_label = 'Other'`,
      `id = '${randomUUID()}'`,
    ]) {
      const e = await h.rawError(null, `update public.cash_movements set ${set} where id = '${id}'`);
      expect(e.message, set).toMatch(/UPDATE on public\.cash_movements is not permitted \(void it and record it again\)/);
      expect(e.code, set).toBe("42501");
    }
    // changing them while voiding is just as refused
    const e = await h.rawError(null, `update public.cash_movements set amount_cents = 5, voided_at = now(), voided_by = '${A().staffId}', void_approved_by = '${MGR().id}', void_reason = 'Mistake' where id = '${id}'`);
    expect(e.code).toBe("42501");
    expect(await first()).toMatchObject({ amount_cents: 500, reason: "Taxi fare", voided_at: null });
  });

  it("the one change the app's role can make is to void it, all four columns together", async () => {
    await move("out", 500);
    const { id } = await first();
    await h.raw("timer_app", voidSql(id));
    expect(await first()).toMatchObject({ voided_at: expect.any(Date), void_reason: "Entered by mistake" });
  });

  it("a void has to be complete: some of the four columns without the rest is refused, by the app's role and the owner", async () => {
    await move("out", 500);
    const { id } = await first();
    for (const role of ["timer_app", null]) {
      for (const set of [
        `voided_at = now()`,
        `voided_at = now(), voided_by = '${A().staffId}'`,
        `voided_at = now(), voided_by = '${A().staffId}', void_approved_by = '${MGR().id}'`,
        `void_reason = 'Entered by mistake'`,
        `voided_at = now(), voided_by = '${A().staffId}', void_approved_by = '${MGR().id}', void_reason = 'ab'`,
      ]) {
        await expect(h.rawError(role, `update public.cash_movements set ${set} where id = '${id}'`), `${role}: ${set}`).resolves.toMatchObject({ code: "23514" });
      }
    }
    expect((await first()).voided_at).toBeNull();
  });

  it("once voided it can't be changed again: the owner is refused by the trigger, the app's role changes no row", async () => {
    await move("out", 500);
    const { id } = await first();
    await voidMovement(A(), MGR(), id, "Entered by mistake");
    const before = await first();

    for (const set of [
      `void_reason = 'A better reason'`,
      `voided_at = null, voided_by = null, void_approved_by = null, void_reason = null`,
      `voided_at = now() + interval '1 hour'`,
      `amount_cents = 5`,
    ]) {
      const e = await h.rawError(null, `update public.cash_movements set ${set} where id = '${id}'`);
      expect(e.message, set).toMatch(/UPDATE on public\.cash_movements is not permitted \(it is already voided\)/);
      expect(e.code, set).toBe("42501");
    }
    // the app's role can't see a voided row as updatable (row level security): the statement runs and changes nothing
    for (const set of [`void_reason = 'A better reason'`, `voided_at = null, voided_by = null, void_approved_by = null, void_reason = null`]) {
      const changed = await h.raw("timer_app", `update public.cash_movements set ${set} where id = '${id}' returning id`);
      expect(changed, set).toHaveLength(0);
    }
    expect(await first()).toEqual(before);
  });

  it("supabase's other roles can neither read nor write it, and service_role cannot change it", async () => {
    await move("out", 500);
    const { id } = await first();
    for (const role of ["anon", "authenticated"]) {
      for (const sql of [`select * from public.cash_movements`, insert(), `update public.cash_movements set void_reason = 'x'`, `delete from public.cash_movements`]) {
        await expect(h.rawError(role, sql), `${role}: ${sql}`).resolves.toMatchObject({ code: "42501" });
      }
    }
    for (const sql of [`update public.cash_movements set amount_cents = 5 where id = '${id}'`, `delete from public.cash_movements`, `truncate public.cash_movements`]) {
      await expect(h.rawError("service_role", sql), sql).resolves.toMatchObject({ code: "42501" });
    }
  });

  it("row level security is on, with select, insert and a void-only update policy for timer_app", async () => {
    const [t] = await h.raw<{ relrowsecurity: boolean }>(null, `select relrowsecurity from pg_class where oid = 'public.cash_movements'::regclass`);
    expect(t.relrowsecurity).toBe(true);
    const policies = await h.raw<{ cmd: string; roles: string }>(null, `select cmd, roles::text from pg_policies where tablename = 'cash_movements' order by cmd`);
    expect(policies.map((p) => [p.cmd, p.roles])).toEqual([
      ["INSERT", "{timer_app}"],
      ["SELECT", "{timer_app}"],
      ["UPDATE", "{timer_app}"],
    ]);
  });

  it("the checks: kind, a 5c amount from $0.05 to $10,000 and a 3 to 200 character reason", async () => {
    const bad = (over: Record<string, string | number | null>) => expect(h.rawError(null, insert(over)));
    await bad({ kind: "'sideways'" }).resolves.toMatchObject({ code: "23514" });
    await bad({ amount_cents: 0 }).resolves.toMatchObject({ code: "23514" });
    await bad({ amount_cents: -5 }).resolves.toMatchObject({ code: "23514" });
    await bad({ amount_cents: 7 }).resolves.toMatchObject({ code: "23514" });
    await bad({ amount_cents: 1_000_005 }).resolves.toMatchObject({ code: "23514" });
    await bad({ reason: "'ab'" }).resolves.toMatchObject({ code: "23514" });
    await bad({ reason: "'   '" }).resolves.toMatchObject({ code: "23514" });
    await bad({ reason: `'${"x".repeat(201)}'` }).resolves.toMatchObject({ code: "23514" });
    await bad({ reason: "null" }).resolves.toMatchObject({ code: "23502" });
    await bad({ created_by: `'${randomUUID()}'` }).resolves.toMatchObject({ code: "23503" });
    const id = randomUUID();
    await h.raw(null, insert({ id: `'${id}'` }));
    await expect(h.rawError(null, insert({ id: `'${id}'` }))).resolves.toMatchObject({ code: "23505" });
    expect(await moveRows()).toHaveLength(1);
  });

  it("the staff who recorded or voided a movement can't be deleted out from under the record", async () => {
    await move("out", 500);
    await expect(h.rawError(null, `delete from public.staff where id = '${A().staffId}'`)).resolves.toMatchObject({ code: expect.stringMatching(/^23503|42501$/) });
  });
});

describe("day_closes carries the drawer", () => {
  it("existing rows read as no float count and nothing paid in or out (the defaults)", async () => {
    await h.sql`
      insert into public.day_closes (business_date, seq, closed_by, float_cents, counted_cash_cents, expected_cash_cents, variance_cents, totals)
      values ('2026-01-01', 1, ${A().staffId}, 0, 100, 100, 0, '{}'::jsonb)`;
    expect(await closeRows()).toMatchObject([{ day_open_id: null, paid_in_cents: 0, paid_out_cents: 0 }]);
  });

  it("paid in and paid out can't be negative or absurd", async () => {
    const base = (set: string) =>
      `insert into public.day_closes (business_date, seq, closed_by, float_cents, counted_cash_cents, expected_cash_cents, variance_cents, totals, ${set.split("=")[0]})
       values ('2026-01-01', 1, '${A().staffId}', 0, 100, 100, 0, '{}', ${set.split("=")[1]})`;
    for (const set of ["paid_in_cents=-5", "paid_out_cents=-5", "paid_in_cents=100000001", "paid_out_cents=100000001"]) {
      await expect(h.rawError(null, base(set)), set).resolves.toMatchObject({ code: "23514" });
    }
  });

  it("a close can only point at a float count that exists, and the count can't be deleted from under it", async () => {
    await count({ floatCents: 15_000 });
    await close({ floatCents: 15_000, countedCashCents: 15_000 });
    await expect(
      h.rawError(
        null,
        `insert into public.day_closes (business_date, seq, closed_by, float_cents, day_open_id, counted_cash_cents, expected_cash_cents, variance_cents, totals)
         values ('2026-01-01', 1, '${A().staffId}', 0, '${randomUUID()}', 100, 100, 0, '{}')`,
      ),
    ).resolves.toMatchObject({ code: "23503" });
    await expect(h.rawError(null, `delete from public.day_opens`)).resolves.toMatchObject({ code: "42501" });
  });
});
