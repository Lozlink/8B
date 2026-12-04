import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import { T0, audits, expectBillAddsUp, getItems, getSession, seedDiscount } from "./helpers/util";
import type { CompDTO } from "@/lib/domain/types";
import { db } from "@/lib/server/db";
import { loadMovements, sumMovements, voidMovement } from "@/lib/server/drawer";
import { getFloor } from "@/lib/server/queries";
import { refundSession } from "@/lib/server/refunds";
import { pushCashRecords } from "@/lib/server/square-cash";
import {
  addCustomItem,
  markPaid,
  openCounterSale,
  removeItem,
  setDiscount,
  splitBill,
  startSession,
  transferSession,
  voidSession,
} from "@/lib/server/sessions";
import {
  addCompPlayer,
  cancelComp,
  createComp,
  drawComp,
  floorCompHolds,
  getComp,
  holdCompTables,
  listComps,
  ordinal,
  payCompPrize,
  prizeReason,
  releaseCompTable,
  takeCompFees,
  updateComp,
  waiveCompFee,
  withdrawCompPlayer,
  type CompDetails,
} from "@/lib/server/comps";
import { getPublicComp, listPublicComps } from "@/lib/server/comps-public";

/*
 * Comps around the bracket: setting up, players, fees, held tables, prizes and what the public
 * site sees. The bracket itself (draws, matches, whole nights) is in comps-bracket.test.ts.
 */

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
  // Stand-in for Supabase's realtime.send, to count the pings.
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
beforeEach(async () => {
  await h.reset();
});

const A = () => h.staff.actor;
const MGR = () => h.staff.manager;
const rejects = (p: Promise<unknown>, match: Record<string, unknown>) => expect(p).rejects.toMatchObject(match);

const details = (over: Partial<CompDetails> = {}): CompDetails => ({
  name: "Friday 8-Ball",
  startsAt: "2026-12-11T19:00:00+11:00",
  format: "single",
  raceTo: 2,
  finalRaceTo: 3,
  gfReset: true,
  entryFeeCents: 1000,
  listed: true,
  ...over,
});

async function newComp(over: Partial<CompDetails> = {}, players: string[] = []): Promise<string> {
  const { compId } = await createComp(A(), details(over));
  for (const name of players) await addCompPlayer(A(), compId, name);
  return compId;
}

function pid(c: CompDTO, name: string): string {
  const p = c.players.find((x) => x.name === name);
  if (!p) throw new Error(`no player ${name} in ${c.name}`);
  return p.id;
}
const player = (c: CompDTO, name: string) => c.players.find((x) => x.name === name);

/** An ISO time this many hours from now (negative: ago). The public list is judged by the database's clock. */
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const compAudits = async (compId: string, action: string) => audits(h, compId, action);
const pings = async (topic: string) =>
  (await h.raw<{ n: number }>(null, `select count(*)::int as n from realtime.sent where topic = '${topic}'`))[0]?.n ?? 0;

// ---------------------------------------------------------------------------
// Setting up
// ---------------------------------------------------------------------------

describe("setting up a comp", () => {
  it("creates a comp with every detail, scheduled and not drawn, and audits it", async () => {
    const id = await newComp({ format: "double", gfReset: false, entryFeeCents: 1500, listed: false });
    const c = await getComp(id);
    expect(c).toMatchObject({
      id,
      name: "Friday 8-Ball",
      startsAt: new Date("2026-12-11T19:00:00+11:00").toISOString(),
      format: "double",
      status: "scheduled",
      entryFeeCents: 1500,
      listed: false,
      playerCount: 0,
      winnerName: null,
      raceTo: 2,
      finalRaceTo: 3,
      gfReset: false,
      players: [],
      matches: [],
      holds: [],
      prizes: [],
      poolCents: 0,
      paidOutCents: 0,
      placings: [],
      canRedraw: false,
    });
    const [a] = await compAudits(id, "comp.create");
    expect(a).toMatchObject({ actor_staff_id: A().staffId, entity: "comp", device_label: "Counter" });
    expect(a.after).toMatchObject({ name: "Friday 8-Ball", format: "double", race_to: 2, final_race_to: 3, entry_fee_cents: 1500, listed: false });
  });

  it("tidies the name and refuses details outside the ranges, in words", async () => {
    const id = await newComp({ name: "  Friday \n  8-Ball  " });
    expect((await getComp(id)).name).toBe("Friday 8-Ball");
    await rejects(createComp(A(), details({ name: "   " })), { status: 400, message: "Give the comp a name." });
    await rejects(createComp(A(), details({ name: "x".repeat(61) })), { status: 400, message: "A comp's name can be 60 characters at most." });
    await rejects(createComp(A(), details({ raceTo: 0 })), { status: 400 });
    await rejects(createComp(A(), details({ finalRaceTo: 16 })), { status: 400 });
    await rejects(createComp(A(), details({ raceTo: 2.5 })), { status: 400 });
    await rejects(createComp(A(), details({ entryFeeCents: -1 })), { status: 400, message: "Enter an entry fee from $0 to $1,000." });
    await rejects(createComp(A(), details({ entryFeeCents: 100_001 })), { status: 400 });
    await rejects(createComp(A(), details({ startsAt: "next friday" })), { status: 400, message: "Choose when the comp starts." });
    const [{ n }] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.comps`;
    expect(n).toBe(1);
  });

  it("changes anything before the draw, auditing only what changed; an unchanged form writes nothing", async () => {
    const id = await newComp();
    const c = await updateComp(A(), id, { name: "Saturday 9-Ball", format: "double", entryFeeCents: 500, raceTo: 3 });
    expect(c).toMatchObject({ name: "Saturday 9-Ball", format: "double", entryFeeCents: 500, raceTo: 3, finalRaceTo: 3 });
    const [a] = await compAudits(id, "comp.update");
    expect(a.before).toEqual({ name: "Friday 8-Ball", format: "single", entry_fee_cents: 1000, race_to: 2 });
    expect(a.after).toEqual({ name: "Saturday 9-Ball", format: "double", entry_fee_cents: 500, race_to: 3 });

    await updateComp(A(), id, { ...details(), name: "Saturday 9-Ball", format: "double", entryFeeCents: 500, raceTo: 3 });
    expect(await compAudits(id, "comp.update")).toHaveLength(1);
  });

  it("once drawn, only the name, start, listing and races change; format, reset and fee are refused", async () => {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    await drawComp(A(), id, { allowUnpaid: true });
    const c = await updateComp(A(), id, { name: "Final night", listed: false, raceTo: 3, finalRaceTo: 5, startsAt: "2026-12-12T19:00:00+11:00" });
    expect(c).toMatchObject({ name: "Final night", listed: false, raceTo: 3, finalRaceTo: 5, status: "running" });
    await rejects(updateComp(A(), id, { format: "double" }), { status: 409, message: "The format can't change once the comp has been drawn." });
    await rejects(updateComp(A(), id, { gfReset: false }), { status: 409 });
    await rejects(updateComp(A(), id, { entryFeeCents: 2000 }), { status: 409, message: "The entry fee can't change once the comp has been drawn." });
    // The whole form sent back unchanged is fine.
    await updateComp(A(), id, { format: "single", gfReset: true, entryFeeCents: 1000 });
  });

  it("a comp that is over can't be changed", async () => {
    const id = await newComp();
    await cancelComp(A(), MGR(), id, "Not enough players");
    await rejects(updateComp(A(), id, { name: "Again" }), { status: 409, message: "This comp was cancelled." });
  });

  it("an unknown or malformed comp id is a 404", async () => {
    await rejects(getComp(randomUUID()), { status: 404 });
    await rejects(getComp("not-a-uuid"), { status: 404 });
    await rejects(addCompPlayer(A(), "not-a-uuid", "Sam"), { status: 404 });
  });

  it("lists comps that aren't over soonest first, then the ones that are, newest first", async () => {
    const later = await newComp({ name: "Later", startsAt: "2026-12-20T19:00:00+11:00" });
    const sooner = await newComp({ name: "Sooner", startsAt: "2026-12-06T19:00:00+11:00" }, ["Sam", "Jo", "Kai"]);
    const oldOne = await newComp({ name: "Old", startsAt: "2026-11-01T19:00:00+11:00" });
    const newerOld = await newComp({ name: "Newer old", startsAt: "2026-11-20T19:00:00+11:00" });
    await cancelComp(A(), MGR(), oldOne, "Rained out");
    await cancelComp(A(), MGR(), newerOld, "Rained out");
    await withdrawCompPlayer(A(), sooner, pid(await getComp(sooner), "Kai"));
    const { comps } = await listComps();
    expect(comps.map((c) => c.id)).toEqual([sooner, later, newerOld, oldOne]);
    expect(comps[0]).toMatchObject({ name: "Sooner", status: "scheduled", playerCount: 2, winnerName: null });
    expect(comps[2].status).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------
// Players
// ---------------------------------------------------------------------------

describe("players", () => {
  it("adds players by display name, tidied, in the order they were added", async () => {
    const id = await newComp();
    await addCompPlayer(A(), id, "  Sam  ");
    const c = await addCompPlayer(A(), id, "Jo\tB");
    expect(c.players.map((p) => [p.name, p.seed, p.withdrawn, p.fee, p.place])).toEqual([
      ["Sam", null, false, "unpaid", null],
      ["Jo B", null, false, "unpaid", null],
    ]);
    expect(c.playerCount).toBe(2);
    const [a] = await compAudits(id, "comp.add_player");
    expect(a.after).toMatchObject({ name: "Sam" });
  });

  it("a name is in once, whatever the capitals and spaces", async () => {
    const id = await newComp({}, ["Sam"]);
    await rejects(addCompPlayer(A(), id, " sAM "), { status: 409, message: "Sam is already in." });
    await rejects(addCompPlayer(A(), id, "   "), { status: 400, message: "Type the player's name." });
    await rejects(addCompPlayer(A(), id, "x".repeat(31)), { status: 400, message: "A player's name can be 30 characters at most." });
  });

  it("a player taken out before the draw is just out; adding the name again puts the same player back", async () => {
    const id = await newComp({}, ["Sam", "Jo"]);
    const sam = pid(await getComp(id), "Sam");
    let c = await withdrawCompPlayer(A(), id, sam);
    expect(player(c, "Sam")).toMatchObject({ withdrawn: true, seed: null });
    expect(c.playerCount).toBe(1);
    await rejects(withdrawCompPlayer(A(), id, sam), { status: 409, message: "Sam has already been taken out." });

    c = await addCompPlayer(A(), id, "SAM");
    expect(c.players.map((p) => [p.id, p.name, p.withdrawn])).toEqual([
      [sam, "SAM", false],
      [pid(c, "Jo"), "Jo", false],
    ]);
    const [, back] = await compAudits(id, "comp.add_player").then((rows) => rows.filter((r) => r.after?.player_id === sam));
    expect(back.after).toMatchObject({ back_in: true, status: "entered" });
    expect((await compAudits(id, "comp.withdraw"))[0].after).toMatchObject({ player_id: sam, status: "withdrawn" });
  });

  it("players can only be added before the draw", async () => {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    await drawComp(A(), id, { allowUnpaid: true });
    await rejects(addCompPlayer(A(), id, "Late"), { status: 409, message: "Players can only be added before the draw. Undo the draw first." });
  });

  it("takes 64 players at most", async () => {
    const id = await newComp({ entryFeeCents: 0 });
    await h.raw(
      null,
      `insert into public.comp_players (comp_id, display_name, added_by)
       select '${id}', 'P' || n, '${A().staffId}' from generate_series(1, 63) n`,
    );
    await addCompPlayer(A(), id, "Number 64");
    await rejects(addCompPlayer(A(), id, "Number 65"), { status: 409, message: "A comp can take 64 players at most." });
  });
});

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

describe("entry fees", () => {
  it("a free comp has nothing to take", async () => {
    const id = await newComp({ entryFeeCents: 0 }, ["Sam"]);
    const c = await getComp(id);
    expect(player(c, "Sam")?.fee).toBe("free");
    await rejects(takeCompFees(A(), id, [pid(c, "Sam")]), { status: 409, message: "This comp is free to enter." });
  });

  it("take fees opens one counter sale named after the comp, a line per player linked to them", async () => {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    let c = await getComp(id);
    const { sessionId, comp } = await takeCompFees(A(), id, [pid(c, "Jo"), pid(c, "Sam")]);
    c = comp;
    const s = await getSession(h, sessionId);
    expect(s).toMatchObject({ kind: "counter", status: "awaiting_payment", customer_name: "Friday 8-Ball", total_cents: 2000 });
    const items = await h.sql<{ name: string; unit_cents: number; quantity: number; kind: string; taxed: boolean; comp_player_id: string }[]>`
      select name, unit_cents, quantity, kind, taxed, comp_player_id from public.session_items where session_id = ${sessionId} order by name desc`;
    expect(items).toEqual([
      { name: "Comp entry: Sam", unit_cents: 1000, quantity: 1, kind: "custom", taxed: true, comp_player_id: pid(c, "Sam") },
      { name: "Comp entry: Jo", unit_cents: 1000, quantity: 1, kind: "custom", taxed: true, comp_player_id: pid(c, "Jo") },
    ]);
    await expectBillAddsUp(h, sessionId);
    expect(c.players.map((p) => [p.name, p.fee, p.feeSessionId])).toEqual([
      ["Sam", "on_bill", sessionId],
      ["Jo", "on_bill", sessionId],
      ["Kai", "unpaid", null],
    ]);
    expect(c.poolCents).toBe(0);
    const [a] = await compAudits(id, "comp.take_fees");
    expect(a.after).toMatchObject({ session_id: sessionId, fee_cents: 1000, total_cents: 2000 });
  });

  it("paid once the bill is paid; the pool is the paid entry lines; nobody is charged twice", async () => {
    const id = await newComp({}, ["Sam", "Jo"]);
    let c = await getComp(id);
    const sam = pid(c, "Sam");
    const { sessionId } = await takeCompFees(A(), id, [sam, pid(c, "Jo")]);
    await rejects(takeCompFees(A(), id, [sam]), { status: 409, message: "Sam's fee is already on a bill." });

    await markPaid(A(), sessionId, "cash", { cardConfirmed: false });
    c = await getComp(id);
    expect(c.players.map((p) => [p.name, p.fee, p.feeSessionId])).toEqual([
      ["Sam", "paid", sessionId],
      ["Jo", "paid", sessionId],
    ]);
    expect(c.poolCents).toBe(2000);
    await rejects(takeCompFees(A(), id, [sam]), { status: 409, message: "Sam has already paid." });
  });

  it("taking a line off the bill, or voiding the sale, makes the fee unpaid again by itself", async () => {
    const id = await newComp({}, ["Sam", "Jo"]);
    let c = await getComp(id);
    const { sessionId } = await takeCompFees(A(), id, [pid(c, "Sam"), pid(c, "Jo")]);
    const [samLine] = (await getItems(h, sessionId)).filter((i) => i.name === "Comp entry: Sam");
    await removeItem(A(), sessionId, samLine.id);
    c = await getComp(id);
    expect([player(c, "Sam")?.fee, player(c, "Jo")?.fee]).toEqual(["unpaid", "on_bill"]);

    // Sam can be charged again, on a new bill.
    const again = await takeCompFees(A(), id, [pid(c, "Sam")]);
    expect(again.sessionId).not.toBe(sessionId);

    await voidSession(A(), MGR(), sessionId, "Wrong bill");
    c = await getComp(id);
    expect([player(c, "Sam")?.fee, player(c, "Jo")?.fee]).toEqual(["on_bill", "unpaid"]);
    expect(player(c, "Sam")?.feeSessionId).toBe(again.sessionId);
  });

  it("refuses an empty list, a player twice, a player from elsewhere and a player taken out", async () => {
    const id = await newComp({}, ["Sam", "Jo"]);
    const other = await newComp({ name: "Other" }, ["Max"]);
    const c = await getComp(id);
    await rejects(takeCompFees(A(), id, []), { status: 400, message: "Choose who is paying." });
    await rejects(takeCompFees(A(), id, [pid(c, "Sam"), pid(c, "Sam")]), { status: 400 });
    await rejects(takeCompFees(A(), id, [pid(await getComp(other), "Max")]), { status: 404, message: "That player isn't in this comp." });
    await withdrawCompPlayer(A(), id, pid(c, "Jo"));
    await rejects(takeCompFees(A(), id, [pid(c, "Sam"), pid(c, "Jo")]), { status: 409, message: "Jo has been taken out of the comp." });
    // Nothing was opened by the refusals.
    const [{ n }] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.sessions`;
    expect(n).toBe(0);
  });

  it("a long comp name is shortened to fit the bill's name", async () => {
    const id = await newComp({ name: "The Very Long Annual Christmas Charity Pool Championship" }, ["Sam"]);
    const { sessionId } = await takeCompFees(A(), id, [pid(await getComp(id), "Sam")]);
    const s = await getSession(h, sessionId);
    expect(s.customer_name).toBe("The Very Long Annual Christmas Charity…");
    expect(s.customer_name?.length).toBeLessThanOrEqual(40);
  });

  it("a manager waives a fee, with a reason; refused once it is paid, on a bill or already waived", async () => {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    let c = await getComp(id);
    const [sam, jo, kai] = [pid(c, "Sam"), pid(c, "Jo"), pid(c, "Kai")];
    await rejects(waiveCompFee(A(), MGR(), id, sam, "x"), { status: 400, message: "Say why the fee is being waived." });

    c = await waiveCompFee(A(), MGR(), id, sam, "Runs the league");
    expect(player(c, "Sam")?.fee).toBe("waived");
    const [a] = await compAudits(id, "comp.waive_fee");
    expect(a).toMatchObject({ approved_by_staff_id: MGR().id, reason: "Runs the league" });
    const [row] = await h.sql`select fee_waived_by, fee_waive_approved_by, fee_waive_reason from public.comp_players where id = ${sam}`;
    expect(row).toEqual({ fee_waived_by: A().staffId, fee_waive_approved_by: MGR().id, fee_waive_reason: "Runs the league" });

    await rejects(waiveCompFee(A(), MGR(), id, sam, "Again"), { status: 409, message: "Sam's fee has already been waived." });
    await rejects(takeCompFees(A(), id, [sam]), { status: 409, message: "Sam's fee was waived." });

    const { sessionId } = await takeCompFees(A(), id, [jo, kai]);
    await rejects(waiveCompFee(A(), MGR(), id, jo, "Changed mind"), { status: 409, message: "Jo's fee is on a bill. Take it off the bill first." });
    await markPaid(A(), sessionId, "cash", { cardConfirmed: false });
    await rejects(waiveCompFee(A(), MGR(), id, kai, "Refund"), { status: 409, message: "Kai has already paid." });
    const free = await newComp({ entryFeeCents: 0 }, ["Max"]);
    await rejects(waiveCompFee(A(), MGR(), free, pid(await getComp(free), "Max"), "Nothing"), {
      status: 409,
      message: "This comp is free to enter.",
    });
  });

  it("a paid entry sale pings the comp screens", async () => {
    const id = await newComp({}, ["Sam"]);
    const { sessionId } = await takeCompFees(A(), id, [pid(await getComp(id), "Sam")]);
    const before = await pings("comps");
    await markPaid(A(), sessionId, "cash", { cardConfirmed: false });
    expect(await pings("comps")).toBeGreaterThan(before);
  });

  it("an entry sale can't be discounted or split; an ordinary counter sale still can", async () => {
    await seedDiscount(h, { id: "D_10", name: "Members 10%", kind: "percent", value: 1000 });
    const id = await newComp({}, ["Sam", "Jo"]);
    const c = await getComp(id);
    const { sessionId } = await takeCompFees(A(), id, [pid(c, "Sam"), pid(c, "Jo")]);
    const noDiscount = { status: 409, message: expect.stringMatching(/^This sale has comp entry fees on it, so it can't be discounted\./) };
    const noSplit = { status: 409, message: expect.stringMatching(/^This sale has comp entry fees on it, so it can't be split\./) };
    await rejects(setDiscount(A(), null, sessionId, { discountId: "D_10" }), noDiscount);
    await rejects(setDiscount(A(), MGR(), sessionId, { custom: { name: "Mates", kind: "amount", value: 500 } }), noDiscount);
    await rejects(splitBill(A(), sessionId, { ways: 2 }), noSplit);
    await rejects(splitBill(A(), sessionId, { amountCents: 1000 }), noSplit);
    expect(await getSession(h, sessionId)).toMatchObject({ discount_kind: null, split_off_cents: 0, total_cents: 2000 });

    const { sessionId: other } = await openCounterSale(A());
    await addCustomItem(A(), other, "Cue tip", 2000);
    await setDiscount(A(), null, other, { discountId: "D_10" });
    expect(await getSession(h, other)).toMatchObject({ discount_kind: "percent", total_cents: 1800 });
    const { partIds } = await splitBill(A(), other, { ways: 2 });
    expect(partIds).toHaveLength(1);
  });

  /** Takes Sam's and Jo's fees ($10 each) on one sale and pays it in cash, sent to Square so it can be refunded. */
  async function paidEntrySale(): Promise<{ id: string; sessionId: string }> {
    const id = await newComp({}, ["Sam", "Jo"]);
    const c = await getComp(id);
    const { sessionId } = await takeCompFees(A(), id, [pid(c, "Sam"), pid(c, "Jo")]);
    await markPaid(A(), sessionId, "cash", { cardConfirmed: false });
    await pushCashRecords();
    return { id, sessionId };
  }

  it("a sale refunded in full counts for nothing: its players are unpaid again and can be charged again", async () => {
    const { id, sessionId } = await paidEntrySale();
    expect((await getComp(id)).poolCents).toBe(2000);
    await refundSession(A(), MGR(), sessionId, "Comp called off", 2000, null);
    expect((await getSession(h, sessionId)).refunded_cents).toBe(2000);

    let c = await getComp(id);
    expect(c.players.map((p) => [p.name, p.fee, p.feeSessionId])).toEqual([
      ["Sam", "unpaid", null],
      ["Jo", "unpaid", null],
    ]);
    expect(c.poolCents).toBe(0);

    const again = await takeCompFees(A(), id, [pid(c, "Sam"), pid(c, "Jo")]);
    await markPaid(A(), again.sessionId, "cash", { cardConfirmed: false });
    c = await getComp(id);
    expect(c.players.map((p) => [p.name, p.fee, p.feeSessionId])).toEqual([
      ["Sam", "paid", again.sessionId],
      ["Jo", "paid", again.sessionId],
    ]);
    expect(c.poolCents).toBe(2000);
  });

  it("a sale refunded in part keeps its players paid, and the refund comes off the pool", async () => {
    const { id, sessionId } = await paidEntrySale();
    await refundSession(A(), MGR(), sessionId, "Jo left early", 500, null);
    const c = await getComp(id);
    expect(c.players.map((p) => [p.name, p.fee])).toEqual([
      ["Sam", "paid"],
      ["Jo", "paid"],
    ]);
    expect(c.poolCents).toBe(1500);
    await rejects(takeCompFees(A(), id, [pid(c, "Jo")]), { status: 409, message: "Jo has already paid." });
  });
});

// ---------------------------------------------------------------------------
// Held tables
// ---------------------------------------------------------------------------

describe("held tables", () => {
  it("holds free tables: the floor shows them, and Start and Move onto them are refused", async () => {
    const id = await newComp();
    const floorPings = await pings("floor");
    const c = await holdCompTables(A(), id, [h.tableId("Table 4"), h.tableId("Table 3")]);
    expect(c.holds).toEqual([
      { tableId: h.tableId("Table 3"), tableName: "Table 3", matchId: null },
      { tableId: h.tableId("Table 4"), tableName: "Table 4", matchId: null },
    ]);
    expect(await pings("floor")).toBeGreaterThan(floorPings);
    expect((await compAudits(id, "comp.hold_table")).map((a) => a.after?.table).sort()).toEqual(["Table 3", "Table 4"]);

    const expected = [
      { tableId: h.tableId("Table 3"), compId: id, compName: "Friday 8-Ball", match: null },
      { tableId: h.tableId("Table 4"), compId: id, compName: "Friday 8-Ball", match: null },
    ];
    expect(await floorCompHolds(db())).toEqual(expected);
    expect((await getFloor()).compHolds).toEqual(expected);

    await rejects(startSession(A(), h.tableId("Table 3"), T0), {
      status: 409,
      message: "Table 3 is held for Friday 8-Ball. Release it from the comp first.",
    });
    const { sessionId } = await startSession(A(), h.tableId("Table 1"), T0);
    await rejects(transferSession(A(), sessionId, h.tableId("Table 4")), { status: 409, message: /Table 4 is held for Friday 8-Ball/ });
  });

  it("refuses a table with a bill on it, out of service or held by another comp, and holds none of the others", async () => {
    const id = await newComp();
    const other = await newComp({ name: "Other comp" });
    await startSession(A(), h.tableId("Table 1"), T0);
    await rejects(holdCompTables(A(), id, [h.tableId("Table 2"), h.tableId("Table 1")]), {
      status: 409,
      message: "Table 1 already has a session.",
    });
    expect((await getComp(id)).holds).toEqual([]);

    await holdCompTables(A(), other, [h.tableId("Table 2")]);
    await rejects(holdCompTables(A(), id, [h.tableId("Table 2")]), { status: 409, message: /Table 2 is held for Other comp/ });

    await h.raw(null, `update public.tables set active = false where name = 'Table 5'`);
    await rejects(holdCompTables(A(), id, [h.tableId("Table 5")]), { status: 409, message: "Table 5 is out of service." });
    await rejects(holdCompTables(A(), id, []), { status: 400 });
  });

  it("holding a table the comp already holds changes nothing", async () => {
    const id = await newComp();
    await holdCompTables(A(), id, [h.tableId("Table 3")]);
    const c = await holdCompTables(A(), id, [h.tableId("Table 3"), h.tableId("Table 4")]);
    expect(c.holds.map((x) => x.tableName)).toEqual(["Table 3", "Table 4"]);
    expect(await compAudits(id, "comp.hold_table")).toHaveLength(2);
  });

  it("a released table can be started straight away; releasing one that isn't held is refused", async () => {
    const id = await newComp();
    await holdCompTables(A(), id, [h.tableId("Table 3")]);
    const c = await releaseCompTable(A(), id, h.tableId("Table 3"));
    expect(c.holds).toEqual([]);
    await startSession(A(), h.tableId("Table 3"), T0);
    await rejects(releaseCompTable(A(), id, h.tableId("Table 3")), { status: 409, message: "That table isn't held for this comp." });
    const [row] = await h.sql`select released_by from public.comp_tables where comp_id = ${id}`;
    expect(row.released_by).toBe(A().staffId);
    expect(await compAudits(id, "comp.release_table")).toHaveLength(1);
  });

  it("a comp that is over can't hold tables", async () => {
    const id = await newComp();
    await cancelComp(A(), MGR(), id, "Called off");
    await rejects(holdCompTables(A(), id, [h.tableId("Table 3")]), { status: 409, message: "This comp was cancelled." });
  });
});

// ---------------------------------------------------------------------------
// Prizes
// ---------------------------------------------------------------------------

describe("prizes", () => {
  it("ordinals and the reason", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 64].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "64th",
    ]);
    expect(prizeReason("Friday 8-Ball", 1, "Sam")).toBe("Comp prize: Friday 8-Ball, 1st, Sam");
    const long = prizeReason("x".repeat(300), 2, "Jo");
    expect(long).toHaveLength(200);
    expect(long.endsWith("…, 2nd, Jo")).toBe(true);
  });

  async function drawnComp(): Promise<{ id: string; c: CompDTO }> {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    return { id, c: await drawComp(A(), id, { allowUnpaid: true }) };
  }

  it("is refused before the draw", async () => {
    const id = await newComp({}, ["Sam"]);
    await rejects(payCompPrize(A(), id, { movementId: randomUUID(), playerId: pid(await getComp(id), "Sam"), place: 1, amountCents: 5000 }), {
      status: 409,
      message: "Prizes are paid once the comp has been drawn.",
    });
  });

  it("is a drawer paid out with the comp's columns, counted by the drawer and sent again safely", async () => {
    const { id, c } = await drawnComp();
    const movementId = randomUUID();
    const prize = { movementId, playerId: pid(c, "Sam"), place: 1, amountCents: 5000 };
    let after = await payCompPrize(A(), id, prize);
    expect(after.prizes).toEqual([
      {
        id: movementId,
        place: 1,
        playerId: pid(c, "Sam"),
        playerName: "Sam",
        amountCents: 5000,
        at: expect.any(String),
        byName: "Sam Staff",
        voided: false,
      },
    ]);
    expect(after.paidOutCents).toBe(5000);
    const [row] = await h.sql`
      select kind, amount_cents, reason, created_by, comp_id, comp_player_id, comp_place from public.cash_movements where id = ${movementId}`;
    expect(row).toEqual({
      kind: "out",
      amount_cents: 5000,
      reason: "Comp prize: Friday 8-Ball, 1st, Sam",
      created_by: A().staffId,
      comp_id: id,
      comp_player_id: pid(c, "Sam"),
      comp_place: 1,
    });

    const now = Date.now();
    const moves = await loadMovements(db(), new Date(now - 3_600_000), new Date(now + 3_600_000));
    expect(moves.map((m) => [m.kind, m.amountCents, m.reason])).toEqual([["out", 5000, "Comp prize: Friday 8-Ball, 1st, Sam"]]);
    expect(sumMovements(moves)).toEqual({ paidInCents: 0, paidOutCents: 5000 });

    // The answer was lost and the iPad sends it again: nothing new.
    after = await payCompPrize(A(), id, prize);
    expect(after.prizes).toHaveLength(1);
    const [{ n }] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.cash_movements`;
    expect(n).toBe(1);
    expect(await compAudits(id, "comp.prize")).toHaveLength(1);
    expect(await audits(h, movementId, "drawer.paid_out")).toHaveLength(1);
    // The same id with something else is a mistake.
    await rejects(payCompPrize(A(), id, { ...prize, amountCents: 4000 }), { status: 409 });
  });

  it("a voided prize stays listed and stops counting", async () => {
    const { id, c } = await drawnComp();
    const first = randomUUID();
    await payCompPrize(A(), id, { movementId: first, playerId: pid(c, "Sam"), place: 1, amountCents: 5000 });
    await payCompPrize(A(), id, { movementId: randomUUID(), playerId: pid(c, "Jo"), place: 2, amountCents: 2000 });
    await voidMovement(A(), MGR(), first, "Wrong amount");
    const after = await getComp(id);
    expect(after.prizes.map((p) => [p.playerName, p.place, p.voided])).toEqual([
      ["Sam", 1, true],
      ["Jo", 2, false],
    ]);
    expect(after.paidOutCents).toBe(2000);
  });

  it("one prize per player: a second is refused until the first is voided; a retry of the first is fine", async () => {
    const { id, c } = await drawnComp();
    const first = { movementId: randomUUID(), playerId: pid(c, "Sam"), place: 1, amountCents: 5000 };
    await payCompPrize(A(), id, first);
    await rejects(payCompPrize(A(), id, { ...first, movementId: randomUUID(), place: 2, amountCents: 2000 }), {
      status: 409,
      message: "Sam has already been paid $50.00 for 1st in this comp. Void that paid out first if it was a mistake.",
    });
    const count = async () => (await h.sql<{ n: number }[]>`select count(*)::int as n from public.cash_movements`)[0].n;
    expect(await count()).toBe(1);
    // The same entry sent again still answers as before.
    expect((await payCompPrize(A(), id, first)).prizes).toHaveLength(1);
    expect(await count()).toBe(1);

    await voidMovement(A(), MGR(), first.movementId, "Wrong place");
    const after = await payCompPrize(A(), id, { movementId: randomUUID(), playerId: pid(c, "Sam"), place: 2, amountCents: 2000 });
    expect(after.prizes.map((p) => [p.playerName, p.place, p.amountCents, p.voided])).toEqual([
      ["Sam", 1, 5000, true],
      ["Sam", 2, 2000, false],
    ]);
    expect(after.paidOutCents).toBe(2000);
  });

  it("players who share a place are each paid", async () => {
    const { id, c } = await drawnComp();
    await payCompPrize(A(), id, { movementId: randomUUID(), playerId: pid(c, "Jo"), place: 3, amountCents: 1000 });
    const after = await payCompPrize(A(), id, { movementId: randomUUID(), playerId: pid(c, "Kai"), place: 3, amountCents: 1000 });
    expect(after.prizes.map((p) => [p.playerName, p.place])).toEqual([
      ["Jo", 3],
      ["Kai", 3],
    ]);
    expect(after.paidOutCents).toBe(2000);
  });

  it("refuses a player from elsewhere, a bad place, a bad amount and a cancelled comp", async () => {
    const { id, c } = await drawnComp();
    const other = await newComp({ name: "Other" }, ["Max"]);
    const sam = pid(c, "Sam");
    const pay = (over: Partial<{ playerId: string; place: number; amountCents: number }>) =>
      payCompPrize(A(), id, { movementId: randomUUID(), playerId: sam, place: 1, amountCents: 5000, ...over });
    await rejects(pay({ playerId: pid(await getComp(other), "Max") }), { status: 404 });
    await rejects(pay({ place: 0 }), { status: 400, message: "Choose a place from 1st to 64th." });
    await rejects(pay({ amountCents: 1003 }), { status: 400, message: "Cash comes in 5c steps. Check the amount." });
    await rejects(pay({ amountCents: 0 }), { status: 400 });
    await cancelComp(A(), MGR(), id, "Called off");
    await rejects(pay({}), { status: 409, message: "This comp was cancelled." });
    const [{ n }] = await h.sql<{ n: number }[]>`select count(*)::int as n from public.cash_movements`;
    expect(n).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Cancelling a comp that hasn't been drawn
// ---------------------------------------------------------------------------

describe("cancelling", () => {
  it("needs a reason, releases every table and leaves the entry fees alone", async () => {
    const id = await newComp({}, ["Sam", "Jo"]);
    const c = await getComp(id);
    const { sessionId } = await takeCompFees(A(), id, [pid(c, "Sam")]);
    await markPaid(A(), sessionId, "cash", { cardConfirmed: false });
    await holdCompTables(A(), id, [h.tableId("Table 3"), h.tableId("Table 4")]);
    await rejects(cancelComp(A(), MGR(), id, "no"), { status: 400 });

    const after = await cancelComp(A(), MGR(), id, "Not enough players");
    expect(after).toMatchObject({ status: "cancelled", holds: [] });
    expect(player(after, "Sam")?.fee).toBe("paid");
    expect((await getSession(h, sessionId)).status).toBe("paid");
    expect(await floorCompHolds(db())).toEqual([]);
    await startSession(A(), h.tableId("Table 3"), T0);
    const [a] = await compAudits(id, "comp.cancel");
    expect(a).toMatchObject({ approved_by_staff_id: MGR().id, reason: "Not enough players" });
    expect(a.after).toMatchObject({ status: "cancelled", released: ["Table 3", "Table 4"] });
    const [row] = await h.sql`select cancelled_by, cancel_approved_by, cancel_reason from public.comps where id = ${id}`;
    expect(row).toEqual({ cancelled_by: A().staffId, cancel_approved_by: MGR().id, cancel_reason: "Not enough players" });
    await rejects(cancelComp(A(), MGR(), id, "Again"), { status: 409, message: "This comp was cancelled." });
  });
});

// ---------------------------------------------------------------------------
// The public site
// ---------------------------------------------------------------------------

describe("what the public site sees", () => {
  it("lists listed comps that aren't cancelled: coming up soonest first, the last 5 results newest first", async () => {
    const soonAt = hoursFromNow(48);
    const soon = await newComp({ name: "Soon", startsAt: soonAt }, ["Sam", "Jo"]);
    const later = await newComp({ name: "Later", startsAt: hoursFromNow(16 * 24) });
    await newComp({ name: "Hidden", listed: false });
    const off = await newComp({ name: "Off" });
    await cancelComp(A(), MGR(), off, "Called off");
    // Six finished comps: only the newest five are shown.
    const finished: string[] = [];
    for (let d = 1; d <= 6; d++) {
      const id = await newComp({ name: `Done ${d}`, startsAt: `2026-11-0${d}T19:00:00+11:00` });
      await h.raw(null, `update public.comps set status = 'finished', drawn_players = 3, draw = 1, finished_at = now() where id = '${id}'`);
      finished.push(id);
    }
    const out = await listPublicComps();
    expect(out.upcoming.map((c) => c.name)).toEqual(["Soon", "Later"]);
    expect(out.upcoming[0]).toEqual({
      id: soon,
      name: "Soon",
      startsAt: soonAt,
      format: "single",
      entryFeeCents: 1000,
      status: "scheduled",
      playerCount: 2,
      winnerName: null,
    });
    expect(out.results.map((c) => c.name)).toEqual(["Done 6", "Done 5", "Done 4", "Done 3", "Done 2"]);
    expect(later).toBeTruthy();
  });

  it("a scheduled comp drops off Coming up 12 hours after its start; a running one stays however long ago it started", async () => {
    const stale = await newComp({ name: "Never run", startsAt: hoursFromNow(-13) });
    await newComp({ name: "Starting late", startsAt: hoursFromNow(-11) });
    const running = await newComp({ name: "Long night", startsAt: hoursFromNow(-72) }, ["Sam", "Jo", "Kai"]);
    await drawComp(A(), running, { allowUnpaid: true });
    expect((await listPublicComps()).upcoming.map((c) => [c.name, c.status])).toEqual([
      ["Long night", "running"],
      ["Starting late", "scheduled"],
    ]);
    // Its page still opens by link, and staff still see it.
    expect((await getPublicComp(stale)).status).toBe("scheduled");
    expect((await listComps()).comps.map((c) => c.name)).toContain("Never run");
  });

  it("one comp: display names only, in the order they entered before the draw; 404 for anything not listed", async () => {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    await withdrawCompPlayer(A(), id, pid(await getComp(id), "Jo"));
    const p = await getPublicComp(id);
    expect(p).toMatchObject({ id, name: "Friday 8-Ball", status: "scheduled", playerCount: 2, players: ["Sam", "Kai"], matches: [], placings: [] });
    expect(p.serverNow).toEqual(expect.any(String));
    // No player or staff ids, fees, holds or prizes.
    const json = JSON.stringify(p);
    for (const pl of (await getComp(id)).players) expect(json).not.toContain(pl.id);
    expect(json).not.toContain(A().staffId);
    expect(Object.keys(p).sort()).toEqual(
      ["entryFeeCents", "finalRaceTo", "format", "id", "matches", "name", "placings", "playerCount", "players", "raceTo", "serverNow", "startsAt", "status", "winnerName"].sort(),
    );

    const hidden = await newComp({ name: "Hidden", listed: false });
    const off = await newComp({ name: "Off" });
    await cancelComp(A(), MGR(), off, "Called off");
    for (const bad of [hidden, off, randomUUID(), "nope"]) {
      await rejects(getPublicComp(bad), { status: 404, message: "That comp isn't listed." });
    }
  });
});

// ---------------------------------------------------------------------------
// Nothing is deleted
// ---------------------------------------------------------------------------

describe("the comp tables keep everything", () => {
  it("timer_app can't delete from them, and the triggers refuse even the superuser", async () => {
    const id = await newComp({}, ["Sam", "Jo", "Kai"]);
    await holdCompTables(A(), id, [h.tableId("Table 3")]);
    await drawComp(A(), id, { allowUnpaid: true });
    for (const t of ["comps", "comp_players", "comp_matches", "comp_tables"]) {
      const e = await h.rawError("timer_app", `delete from public.${t}`);
      expect(e.code, t).toBe("42501");
      const s = await h.rawError(null, `delete from public.${t}`);
      expect(s.message, t).toMatch(/never deleted/);
    }
  });
});
