import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import { T0, audits } from "./helpers/util";
import type { CompDTO, CompMatchDTO } from "@/lib/domain/types";
import type { Side } from "@/lib/comps";
import { db } from "@/lib/server/db";
import { getFloor } from "@/lib/server/queries";
import { markPaid, startSession } from "@/lib/server/sessions";
import {
  addCompPlayer,
  cancelComp,
  changeCompResult,
  createComp,
  drawComp,
  finishComp,
  floorCompHolds,
  getComp,
  holdCompTables,
  listComps,
  recordCompResult,
  releaseCompTable,
  startCompMatch,
  takeCompFees,
  undoCompDraw,
  unstartCompMatch,
  updateComp,
  waiveCompFee,
  withdrawCompPlayer,
  type CompDetails,
} from "@/lib/server/comps";
import { getPublicComp, listPublicComps } from "@/lib/server/comps-public";

/*
 * The bracket as the server runs it: the draw, matches on tables, results, withdrawals, finishing
 * and cancelling, and whole nights of single and double elimination.
 */

let h: Harness;
beforeAll(async () => {
  h = await bootHarness();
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
  entryFeeCents: 0,
  listed: true,
  ...over,
});

const NAMES = ["Sam", "Jo", "Kai", "Max", "Ava", "Leo", "Mia", "Zoe"];

async function newComp(over: Partial<CompDetails> = {}, n = 0): Promise<string> {
  const { compId } = await createComp(A(), details(over));
  for (const name of NAMES.slice(0, n)) await addCompPlayer(A(), compId, name);
  return compId;
}

/** A comp drawn with n players and Tables 3 and 4 held. Fixed seeds: the shuffle keeps its order. */
async function drawn(n: number, over: Partial<CompDetails> = {}): Promise<{ id: string; c: CompDTO }> {
  const id = await newComp(over, n);
  await holdCompTables(A(), id, [h.tableId("Table 3"), h.tableId("Table 4")]);
  return { id, c: await drawComp(A(), id, { allowUnpaid: true }, keepOrder) };
}
/** With Math.random() always 0.999…, Fisher–Yates leaves the list as it is: seeds follow the sign-up order. */
const keepOrder = () => 0.999999;

function pid(c: CompDTO, name: string): string {
  const p = c.players.find((x) => x.name === name);
  if (!p) throw new Error(`no player ${name}`);
  return p.id;
}
function match(c: CompDTO, code: string): CompMatchDTO {
  const m = c.matches.find((x) => x.code === code);
  if (!m) throw new Error(`no match ${code} in ${c.matches.map((x) => x.code).join(" ")}`);
  return m;
}
const ready = (c: CompDTO) => c.matches.filter((m) => m.status === "ready");
/** The winner on `race` frames, the loser one short. */
const win = (winner: Side, race: number) => ({ winner, aFrames: winner === "a" ? race : race - 1, bFrames: winner === "b" ? race : race - 1 });
const rowsPerDraw = async (compId: string) =>
  h.sql<{ draw: number; n: number }[]>`select draw, count(*)::int as n from public.comp_matches where comp_id = ${compId} group by draw order by draw`;

/** Every player is in at most one match that is ready or on a table. */
function nobodyTwiceAtOnce(c: CompDTO): void {
  const busy = c.matches
    .filter((m) => m.status === "ready" || m.status === "on_table")
    .flatMap((m) => [m.a.playerId, m.b.playerId])
    .filter((x): x is string => x !== null);
  expect(new Set(busy).size).toBe(busy.length);
}

/**
 * Plays the comp out: each ready match goes on a held table and gets a result. `pick` chooses
 * the winner (default: side a). Returns the last state and how many matches were played.
 */
async function playOut(id: string, pick: (m: CompMatchDTO) => Side = () => "a"): Promise<{ c: CompDTO; played: number }> {
  let c = await getComp(id);
  let played = 0;
  for (let guard = 0; guard < 200; guard++) {
    nobodyTwiceAtOnce(c);
    const next = ready(c)[0];
    if (!next) break;
    const table = c.holds.find((x) => x.matchId === null);
    if (!table) throw new Error("no free held table");
    c = await startCompMatch(A(), id, next.id, table.tableId);
    expect(match(c, next.code)).toMatchObject({ status: "on_table", table: { id: table.tableId, name: table.tableName } });
    c = await recordCompResult(A(), id, next.id, win(pick(next), next.raceTo));
    played++;
  }
  return { c, played };
}

// ---------------------------------------------------------------------------
// The draw
// ---------------------------------------------------------------------------

describe("the draw", () => {
  it("needs 3 players for single and 4 for double, 64 at most", async () => {
    const single = await newComp({}, 2);
    await rejects(drawComp(A(), single, { allowUnpaid: true }), {
      status: 409,
      message: "Single elimination needs at least 3 players. There are 2.",
    });
    const double = await newComp({ name: "Double", format: "double" }, 3);
    await rejects(drawComp(A(), double, { allowUnpaid: true }), {
      status: 409,
      message: "Double elimination needs at least 4 players. There are 3.",
    });
    const empty = await newComp({ name: "Empty" });
    await rejects(drawComp(A(), empty, { allowUnpaid: true }), { message: "Single elimination needs at least 3 players. Nobody is in yet." });
    expect((await getComp(single)).status).toBe("scheduled");
  });

  it("warns about unpaid fees (on a bill counts as unpaid) and draws once told to go ahead", async () => {
    const id = await newComp({ entryFeeCents: 1000 }, 4);
    let c = await getComp(id);
    const { sessionId } = await takeCompFees(A(), id, [pid(c, "Sam")]);
    await waiveCompFee(A(), MGR(), id, pid(c, "Kai"), "Organiser");
    await rejects(drawComp(A(), id, { allowUnpaid: false }), {
      status: 409,
      code: "fees_unpaid",
      message: "Sam, Jo and Max haven't paid.",
      detail: { names: ["Sam", "Jo", "Max"] },
    });
    await markPaid(A(), sessionId, "cash", { cardConfirmed: false });
    await rejects(drawComp(A(), id, { allowUnpaid: false }), { code: "fees_unpaid", detail: { names: ["Jo", "Max"] } });

    c = await drawComp(A(), id, { allowUnpaid: true });
    expect(c.status).toBe("running");
    const [a] = await audits(h, id, "comp.draw");
    expect(a.reason).toBe("Drawn with fees not paid: Jo and Max");
    expect(a.after).toMatchObject({ draw: 1, players: 4, unpaid: ["Jo", "Max"] });
  });

  it("a free comp draws without a warning; players taken out are left out", async () => {
    const id = await newComp({}, 5);
    await withdrawCompPlayer(A(), id, pid(await getComp(id), "Kai"));
    const c = await drawComp(A(), id, { allowUnpaid: false }, keepOrder);
    expect(c).toMatchObject({ status: "running", playerCount: 4, canRedraw: true });
    expect(c.players.map((p) => [p.name, p.seed])).toEqual([
      ["Sam", 1],
      ["Jo", 2],
      ["Kai", null],
      ["Max", 3],
      ["Ava", 4],
    ]);
    const [row] = await h.sql`select draw, drawn_players, drawn_by from public.comps where id = ${id}`;
    expect(row).toEqual({ draw: 1, drawn_players: 4, drawn_by: A().staffId });
    // 4 players: two semi-finals and a final.
    expect(c.matches.map((m) => [m.code, m.roundName, m.status, m.a.name, m.b.name])).toEqual([
      ["W1-1", "Semi-final", "ready", "Sam", "Ava"],
      ["W1-2", "Semi-final", "ready", "Jo", "Max"],
      ["W2-1", "Final", "waiting", null, null],
    ]);
    expect(match(c, "W2-1")).toMatchObject({ raceTo: 3, a: { from: "Winner of W1-1", bye: false }, b: { from: "Winner of W1-2" } });
    expect(match(c, "W1-1")).toMatchObject({ raceTo: 2, a: { from: null, frames: null } });
  });

  it("a random draw gives every player who is in a different seed, 1 to n", async () => {
    const id = await newComp({}, 8);
    const c = await drawComp(A(), id, { allowUnpaid: true });
    expect(c.players.map((p) => p.seed).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("can be redrawn and undone until a match starts; old draws' rows stay under their number", async () => {
    const { id } = await drawn(4);
    let c = await drawComp(A(), id, { allowUnpaid: true });
    expect(await rowsPerDraw(id)).toEqual([
      { draw: 1, n: 3 },
      { draw: 2, n: 3 },
    ]);
    expect((await audits(h, id, "comp.draw"))[1].after).toMatchObject({ draw: 2, redraw: true });

    c = await undoCompDraw(A(), id);
    expect(c).toMatchObject({ status: "scheduled", matches: [], canRedraw: false });
    expect(c.players.every((p) => p.seed === null)).toBe(true);
    const [row] = await h.sql`select draw, drawn_players, drawn_at from public.comps where id = ${id}`;
    expect(row).toEqual({ draw: 2, drawn_players: null, drawn_at: null });
    await rejects(undoCompDraw(A(), id), { status: 409, message: "The comp hasn't been drawn yet." });

    // A late player, then the draw again: a fresh draw number.
    await addCompPlayer(A(), id, "Late");
    c = await drawComp(A(), id, { allowUnpaid: true });
    expect(c.playerCount).toBe(5);
    expect(await rowsPerDraw(id)).toEqual([
      { draw: 1, n: 3 },
      { draw: 2, n: 3 },
      { draw: 3, n: 7 },
    ]);
    expect(c.matches).toHaveLength(7);
    expect(await audits(h, id, "comp.undo_draw")).toHaveLength(1);
  });

  it("is fixed once a match is on a table or has a result", async () => {
    const { id, c } = await drawn(4);
    const semi = match(c, "W1-1");
    let after = await startCompMatch(A(), id, semi.id, h.tableId("Table 3"));
    expect(after.canRedraw).toBe(false);
    await rejects(drawComp(A(), id, { allowUnpaid: true }), { status: 409, message: "A match has started, so the draw is fixed." });
    await rejects(undoCompDraw(A(), id), { status: 409, message: "A match has started, so the draw is fixed." });
    after = await unstartCompMatch(A(), id, semi.id);
    expect(after.canRedraw).toBe(true);
    after = await recordCompResult(A(), id, semi.id, { winner: "a" });
    expect(after.canRedraw).toBe(false);
    await rejects(drawComp(A(), id, { allowUnpaid: true }), { status: 409 });
  });

  it("a walkover alone doesn't fix the draw: a redraw leaves the withdrawn player out", async () => {
    const { id, c } = await drawn(4);
    let after = await withdrawCompPlayer(A(), id, pid(c, "Sam"));
    expect(match(after, "W1-1")).toMatchObject({ status: "done", walkover: true, winner: "b" });
    expect(after.canRedraw).toBe(true);
    after = await drawComp(A(), id, { allowUnpaid: true });
    expect(after.matches.every((m) => m.a.playerId !== pid(c, "Sam") && m.b.playerId !== pid(c, "Sam"))).toBe(true);
    expect(after.playerCount).toBe(3);
  });

  it("a comp that is over can't be drawn", async () => {
    const id = await newComp({}, 3);
    await cancelComp(A(), MGR(), id, "Called off");
    await rejects(drawComp(A(), id, { allowUnpaid: true }), { status: 409, message: "This comp was cancelled." });
  });
});

// ---------------------------------------------------------------------------
// Matches
// ---------------------------------------------------------------------------

describe("matches on tables", () => {
  it("a ready match goes on a free held table; the floor shows it; it can come off again", async () => {
    const { id, c } = await drawn(4);
    const semi = match(c, "W1-1");
    await rejects(startCompMatch(A(), id, semi.id, h.tableId("Table 1")), {
      status: 409,
      message: "That table isn't held for this comp. Hold it first.",
    });
    await rejects(startCompMatch(A(), id, match(c, "W2-1").id, h.tableId("Table 3")), {
      status: 409,
      message: "That match is waiting for an earlier result.",
    });

    let after = await startCompMatch(A(), id, semi.id, h.tableId("Table 3"));
    expect(match(after, "W1-1")).toMatchObject({ status: "on_table", table: { id: h.tableId("Table 3"), name: "Table 3" } });
    expect(after.holds).toEqual([
      { tableId: h.tableId("Table 3"), tableName: "Table 3", matchId: semi.id },
      { tableId: h.tableId("Table 4"), tableName: "Table 4", matchId: null },
    ]);
    const onFloor = {
      tableId: h.tableId("Table 3"),
      compId: id,
      compName: "Friday 8-Ball",
      match: { id: semi.id, code: "W1-1", roundName: "Semi-final", aName: "Sam", bName: "Max", raceTo: 2 },
    };
    expect((await floorCompHolds(db()))[0]).toEqual(onFloor);
    expect((await getFloor()).compHolds[0]).toEqual(onFloor);
    const [row] = await h.sql`select started_by, started_at from public.comp_matches where id = ${semi.id}`;
    expect(row.started_by).toBe(A().staffId);

    await rejects(startCompMatch(A(), id, match(c, "W1-2").id, h.tableId("Table 3")), {
      status: 409,
      message: "Table 3 already has a match on it.",
    });
    await rejects(startCompMatch(A(), id, semi.id, h.tableId("Table 4")), { status: 409, message: "That match is already on a table." });
    await rejects(releaseCompTable(A(), id, h.tableId("Table 3")), {
      status: 409,
      message: "A match is on Table 3. Enter its result or take it off the table first.",
    });

    after = await unstartCompMatch(A(), id, semi.id);
    expect(match(after, "W1-1")).toMatchObject({ status: "ready", table: null });
    expect((await floorCompHolds(db()))[0].match).toBeNull();
    const [back] = await h.sql`select table_id, started_at, started_by from public.comp_matches where id = ${semi.id}`;
    expect(back).toEqual({ table_id: null, started_at: null, started_by: null });
    await rejects(unstartCompMatch(A(), id, semi.id), { status: 409, message: "That match isn't on a table." });
    expect((await audits(h, id)).map((a) => a.action)).toContain("comp.unstart_match");
  });

  it("a result: frames optional, both or neither; the winner has exactly the race, the loser fewer", async () => {
    const { id, c } = await drawn(4);
    const semi = match(c, "W1-1");
    await startCompMatch(A(), id, semi.id, h.tableId("Table 3"));
    await rejects(recordCompResult(A(), id, semi.id, { winner: "a", aFrames: 1, bFrames: 0 }), {
      status: 400,
      message: "It's a race to 2, so the winner has 2 frames.",
    });
    await rejects(recordCompResult(A(), id, semi.id, { winner: "a", aFrames: 2, bFrames: 2 }), {
      status: 400,
      message: "The loser has fewer than 2 frames.",
    });
    await rejects(recordCompResult(A(), id, semi.id, { winner: "b", aFrames: 2, bFrames: 1 }), { status: 400 });
    await rejects(recordCompResult(A(), id, semi.id, { winner: "a", aFrames: 2 }), {
      status: 400,
      message: "Enter both players' frames, or neither.",
    });
    await rejects(recordCompResult(A(), id, semi.id, { winner: "a", aFrames: 2, bFrames: -1 }), { status: 400 });

    let after = await recordCompResult(A(), id, semi.id, { winner: "b", aFrames: 1, bFrames: 2 });
    expect(match(after, "W1-1")).toMatchObject({
      status: "done",
      winner: "b",
      walkover: false,
      a: { name: "Sam", frames: 1 },
      b: { name: "Max", frames: 2 },
      table: { name: "Table 3" },
      canChangeResult: true,
    });
    // The table is free for the next match; the winner moves on.
    expect(after.holds[0].matchId).toBeNull();
    expect(match(after, "W2-1").a).toMatchObject({ name: "Max", from: null });
    await rejects(recordCompResult(A(), id, semi.id, { winner: "a" }), { status: 409, message: "That match already has a result." });

    // Straight from ready, with no frames.
    after = await recordCompResult(A(), id, match(c, "W1-2").id, { winner: "a" });
    expect(match(after, "W1-2")).toMatchObject({ status: "done", winner: "a", a: { frames: null }, b: { frames: null }, table: null });
    // The final is a race to 3.
    const final = match(after, "W2-1");
    expect(final).toMatchObject({ status: "ready", raceTo: 3 });
    await rejects(recordCompResult(A(), id, final.id, win("a", 2)), { status: 400, message: "It's a race to 3, so the winner has 3 frames." });
    const [r] = await audits(h, id, "comp.result");
    expect(r.after).toMatchObject({ winner: "b", winner_name: "Max", a_frames: 1, b_frames: 2 });
    expect(r.before).toMatchObject({ code: "W1-1", status: "on_table", table: "Table 3" });
    const [row] = await h.sql`select finished_by from public.comp_matches where id = ${semi.id}`;
    expect(row.finished_by).toBe(A().staffId);
  });

  it("a manager changes a result while nothing after it has started; then it is refused", async () => {
    const { id, c } = await drawn(4);
    await recordCompResult(A(), id, match(c, "W1-1").id, win("a", 2));
    let after = await recordCompResult(A(), id, match(c, "W1-2").id, win("a", 2));
    expect(match(after, "W2-1")).toMatchObject({ a: { name: "Sam" }, b: { name: "Jo" } });

    after = await changeCompResult(A(), MGR(), id, match(c, "W1-1").id, win("b", 2), "Scores were swapped");
    expect(match(after, "W1-1")).toMatchObject({ winner: "b", a: { frames: 1 }, b: { frames: 2 } });
    expect(match(after, "W2-1")).toMatchObject({ status: "ready", a: { name: "Max" }, b: { name: "Jo" } });
    const [a] = await audits(h, id, "comp.change_result");
    expect(a).toMatchObject({ approved_by_staff_id: MGR().id, reason: "Scores were swapped" });
    expect(a.before).toMatchObject({ code: "W1-1", winner: "a", winner_name: "Sam", a_frames: 2, b_frames: 1 });
    expect(a.after).toMatchObject({ winner: "b", winner_name: "Max", a_frames: 1, b_frames: 2 });
    await rejects(changeCompResult(A(), MGR(), id, match(c, "W1-1").id, win("a", 2), "x"), { status: 400 });

    after = await startCompMatch(A(), id, match(c, "W2-1").id, h.tableId("Table 3"));
    expect(match(after, "W1-1").canChangeResult).toBe(false);
    await rejects(changeCompResult(A(), MGR(), id, match(c, "W1-1").id, win("a", 2), "Changed again"), {
      status: 409,
      message: "Matches after this one have been played. Change those first.",
    });
    // Nothing moved.
    expect(match(await getComp(id), "W2-1")).toMatchObject({ status: "on_table", a: { name: "Max" } });
  });

  it("a race changed mid-comp applies to matches not played yet; a played one keeps its own", async () => {
    const { id, c } = await drawn(4);
    await recordCompResult(A(), id, match(c, "W1-1").id, win("a", 2));
    const after = await updateComp(A(), id, { raceTo: 4 });
    expect(match(after, "W1-1").raceTo).toBe(2);
    expect(match(after, "W1-2").raceTo).toBe(4);
    await rejects(recordCompResult(A(), id, match(c, "W1-2").id, win("a", 2)), { status: 400, message: "It's a race to 4, so the winner has 4 frames." });
    // A correction to the played match is held to the race it was played to.
    const changed = await changeCompResult(A(), MGR(), id, match(c, "W1-1").id, win("b", 2), "Scores were swapped");
    expect(match(changed, "W1-1")).toMatchObject({ winner: "b", raceTo: 2 });
  });

  it("a walkover can't be changed", async () => {
    const { id, c } = await drawn(4);
    await withdrawCompPlayer(A(), id, pid(c, "Sam"));
    await rejects(changeCompResult(A(), MGR(), id, match(c, "W1-1").id, win("a", 2), "Came back"), {
      status: 409,
      message: "Only a result that was played can be changed.",
    });
  });
});

// ---------------------------------------------------------------------------
// Withdrawals after the draw
// ---------------------------------------------------------------------------

describe("withdrawing after the draw", () => {
  it("the opponent gets a walkover, and later matches the player reaches are walkovers too", async () => {
    const { id, c } = await drawn(4);
    // Sam wins the first semi, then withdraws before the final.
    await recordCompResult(A(), id, match(c, "W1-1").id, win("a", 2));
    const after = await withdrawCompPlayer(A(), id, pid(c, "Sam"));
    expect(match(after, "W1-1")).toMatchObject({ status: "done", winner: "a", walkover: false });
    // The final is waiting for Jo v Kai: when that's played, its winner takes the title on a walkover.
    const done = await recordCompResult(A(), id, match(c, "W1-2").id, win("b", 2));
    expect(match(done, "W2-1")).toMatchObject({ status: "done", walkover: true, winner: "b", b: { name: "Kai" } });
    expect(done.winnerName).toBe("Kai");
    const [a] = await audits(h, id, "comp.withdraw");
    expect(a.after).toMatchObject({ status: "withdrawn" });
  });

  it("a match of theirs on a table comes off it, and the table is free for the next match", async () => {
    const { id, c } = await drawn(4);
    const semi = match(c, "W1-1");
    await startCompMatch(A(), id, semi.id, h.tableId("Table 3"));
    const after = await withdrawCompPlayer(A(), id, pid(c, "Max"));
    expect(match(after, "W1-1")).toMatchObject({ status: "done", walkover: true, winner: "a", table: null });
    expect(after.holds[0]).toEqual({ tableId: h.tableId("Table 3"), tableName: "Table 3", matchId: null });
    expect((await floorCompHolds(db()))[0].match).toBeNull();
    const [row] = await h.sql`select table_id, started_at from public.comp_matches where id = ${semi.id}`;
    expect(row).toEqual({ table_id: null, started_at: null });
    // The withdrawal is recorded with the table it came off.
    const [a] = await audits(h, id, "comp.withdraw");
    expect(a.after).toMatchObject({ off_table: "Table 3", matches: expect.arrayContaining(["W1-1"]) });
    // The table takes the next match.
    await startCompMatch(A(), id, match(c, "W1-2").id, h.tableId("Table 3"));
  });
});

// ---------------------------------------------------------------------------
// Whole nights
// ---------------------------------------------------------------------------

describe("a whole night", () => {
  it("single elimination, 5 players: byes, 4 matches played, a champion, places, finish releases the tables", async () => {
    const { id, c } = await drawn(5);
    // S = 8: seeds 6, 7 and 8 are byes, so seeds 1–3 go straight through and only 4 v 5 plays.
    expect(c.matches).toHaveLength(7);
    const byes = c.matches.filter((m) => m.status === "bye");
    expect(byes).toHaveLength(3);
    expect(byes.every((m) => m.a.bye !== m.b.bye)).toBe(true);
    // Jo and Kai both had byes, so their round-2 match is ready straight away.
    expect(ready(c).map((m) => [m.code, m.a.name, m.b.name])).toEqual([
      ["W1-2", "Max", "Ava"],
      ["W2-2", "Jo", "Kai"],
    ]);
    await rejects(finishComp(A(), id), { status: 409, message: "4 matches are still to be played." });

    const { c: end, played } = await playOut(id);
    expect(played).toBe(4);
    expect(end.winnerName).toBe("Sam");
    expect(end.placings.map((p) => [p.place, p.names.sort()])).toEqual([
      [1, ["Sam"]],
      [2, ["Jo"]],
      [3, ["Kai", "Max"]],
      [5, ["Ava"]],
    ]);
    expect(end.players.find((p) => p.name === "Sam")?.place).toBe(1);
    expect(end.matches.every((m) => m.status === "done" || m.status === "bye")).toBe(true);

    const finished = await finishComp(A(), id);
    expect(finished).toMatchObject({ status: "finished", holds: [], winnerName: "Sam" });
    expect(finished.matches.every((m) => !m.canChangeResult)).toBe(true);
    expect(await floorCompHolds(db())).toEqual([]);
    await startSession(A(), h.tableId("Table 3"), T0);
    const [a] = await audits(h, id, "comp.finish");
    expect(a.after).toMatchObject({ status: "finished", winner: "Sam", released: ["Table 3", "Table 4"] });
    expect((await listComps()).comps[0]).toMatchObject({ status: "finished", winnerName: "Sam" });
    await rejects(finishComp(A(), id), { status: 409, message: "This comp has finished." });

    // The public bracket leaves the byes out.
    const pub = await getPublicComp(id);
    expect(pub).toMatchObject({ status: "finished", winnerName: "Sam", players: ["Sam", "Jo", "Kai", "Max", "Ava"] });
    expect(pub.matches).toHaveLength(4);
    expect(pub.matches.every((m) => m.status === "done" && m.tableName === null)).toBe(true);
    expect(pub.placings[0]).toEqual({ place: 1, names: ["Sam"] });
    expect((await listPublicComps()).results.map((x) => [x.name, x.winnerName])).toEqual([["Friday 8-Ball", "Sam"]]);
  });

  it("double elimination, 6 players, with the reset final played: 11 matches", async () => {
    const { id, c } = await drawn(6, { format: "double", gfReset: true });
    expect(c.matches.some((m) => m.bracket === "L")).toBe(true);
    expect(match(c, "GF2-1")).toMatchObject({ roundName: "Grand final (reset)", raceTo: 3 });
    // Side a wins everywhere, except the first grand final: the losers' bracket winner (side b) takes it.
    const { c: end, played } = await playOut(id, (m) => (m.code === "GF1-1" ? "b" : "a"));
    expect(played).toBe(2 * 6 - 1);
    expect(match(end, "GF1-1")).toMatchObject({ status: "done", winner: "b" });
    expect(match(end, "GF2-1").status).toBe("done");
    expect(end.winnerName).not.toBeNull();
    expect(end.placings[0].place).toBe(1);
    expect(end.placings[1].place).toBe(2);
    // Everyone but the champion lost twice; the champion once (the first final).
    const losses = new Map<string, number>();
    for (const m of end.matches) {
      if (m.status !== "done" || !m.winner) continue;
      const loser = m.winner === "a" ? m.b.playerId : m.a.playerId;
      if (loser) losses.set(loser, (losses.get(loser) ?? 0) + 1);
    }
    const champ = end.players.find((p) => p.place === 1);
    expect(champ && losses.get(champ.id)).toBe(1);
    for (const p of end.players) if (p.id !== champ?.id) expect(losses.get(p.id), p.name).toBe(2);

    const finished = await finishComp(A(), id);
    expect(finished.status).toBe("finished");
  });

  it("double elimination without the reset being needed: the reset shows as not needed and is hidden from the public", async () => {
    const { id } = await drawn(4, { format: "double", gfReset: true });
    const { c: end, played } = await playOut(id);
    expect(played).toBe(2 * 4 - 2);
    expect(match(end, "GF2-1").status).toBe("not_needed");
    expect((await getPublicComp(id)).matches.some((m) => m.code === "GF2-1")).toBe(false);
    await finishComp(A(), id);
  });

  it("the public bracket shows the table while a match is on it", async () => {
    const { id, c } = await drawn(4);
    await startCompMatch(A(), id, match(c, "W1-1").id, h.tableId("Table 4"));
    const pub = await getPublicComp(id);
    expect(pub.status).toBe("running");
    expect(pub.matches.find((m) => m.code === "W1-1")).toMatchObject({
      status: "on_table",
      tableName: "Table 4",
      a: { name: "Sam", from: null, frames: null },
      b: { name: "Max" },
    });
    expect(pub.matches.find((m) => m.code === "W2-1")).toMatchObject({ status: "waiting", a: { name: null, from: "Winner of W1-1" } });
    expect(pub.players).toEqual(["Sam", "Jo", "Kai", "Max"]);
  });
});

// ---------------------------------------------------------------------------
// Cancelling a running comp
// ---------------------------------------------------------------------------

describe("cancelling a running comp", () => {
  it("matches on tables come off them and every table is released", async () => {
    const { id, c } = await drawn(4);
    await startCompMatch(A(), id, match(c, "W1-1").id, h.tableId("Table 3"));
    await startCompMatch(A(), id, match(c, "W1-2").id, h.tableId("Table 4"));
    const after = await cancelComp(A(), MGR(), id, "Power cut");
    expect(after).toMatchObject({ status: "cancelled", holds: [], canRedraw: false });
    expect(after.matches.filter((m) => m.status === "on_table")).toEqual([]);
    expect(match(after, "W1-1")).toMatchObject({ status: "ready", table: null });
    expect(await floorCompHolds(db())).toEqual([]);
    await startSession(A(), h.tableId("Table 3"), T0);
    await rejects(recordCompResult(A(), id, match(c, "W1-1").id, { winner: "a" }), { status: 409, message: "This comp was cancelled." });
    await rejects(getPublicComp(id), { status: 404 });
  });
});
