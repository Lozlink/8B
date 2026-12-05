import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import {
  bracketSections,
  canFinish,
  canTakeFee,
  checkCompForm,
  checkPlayerName,
  checkPrizeAmount,
  clampLoserFrames,
  compChanges,
  compFormFrom,
  drawDialogApplies,
  drawReadiness,
  feeChip,
  feesUnpaidNames,
  freeHolds,
  holdableTables,
  listNames,
  matchInDraw,
  matchLine,
  matchState,
  newCompForm,
  nextPrizePlace,
  ordinal,
  playerDialogApplies,
  readyMatches,
  resultBody,
  resultOf,
  scoreText,
  sideLabel,
  splitComps,
  suggestedPrizePlayer,
  unpaidNames,
} from "./comps-view";
import { makeSession } from "./session-fixture";
import type { CompDTO, CompMatchDTO, CompPlayerDTO, CompSideDTO, CompSummaryDTO, FloorDTO } from "@/lib/domain/types";

const TZ = "Australia/Sydney";

function side(over: Partial<CompSideDTO> = {}): CompSideDTO {
  return { playerId: null, name: null, bye: false, from: null, frames: null, ...over };
}

function player(id: string, over: Partial<CompPlayerDTO> = {}): CompPlayerDTO {
  return { id, name: id, seed: null, withdrawn: false, fee: "unpaid", feeSessionId: null, place: null, ...over };
}

function match(over: Partial<CompMatchDTO> = {}): CompMatchDTO {
  const bracket = over.bracket ?? "W";
  const round = over.round ?? 1;
  const slot = over.slot ?? 1;
  return {
    id: `${bracket}${round}-${slot}`,
    code: `${bracket}${round}-${slot}`,
    bracket,
    round,
    slot,
    roundName: `Round ${round}`,
    status: "waiting",
    raceTo: 2,
    a: side(),
    b: side(),
    winner: null,
    walkover: false,
    table: null,
    canChangeResult: false,
    ...over,
  };
}

function comp(over: Partial<CompDTO> = {}): CompDTO {
  return {
    id: "c-1",
    name: "Tuesday 8-ball",
    startsAt: "2026-12-08T08:00:00.000Z",
    format: "single",
    status: "scheduled",
    entryFeeCents: 1000,
    listed: true,
    playerCount: 0,
    winnerName: null,
    raceTo: 2,
    finalRaceTo: 3,
    gfReset: true,
    players: [],
    matches: [],
    holds: [],
    prizes: [],
    poolCents: 0,
    paidOutCents: 0,
    placings: [],
    canRedraw: false,
    ...over,
  };
}

describe("words for states", () => {
  it("names every fee state in words", () => {
    expect(feeChip("free").label).toBe("Free");
    expect(feeChip("unpaid").label).toBe("Unpaid");
    expect(feeChip("on_bill").label).toBe("On a bill");
    expect(feeChip("paid").label).toBe("Paid");
    expect(feeChip("waived").label).toBe("Waived");
  });

  it("writes ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101].map(ordinal)).toEqual([
      "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st",
    ]);
  });

  it("lists names in a sentence", () => {
    expect(listNames([])).toBe("");
    expect(listNames(["Sam"])).toBe("Sam");
    expect(listNames(["Sam", "Jo"])).toBe("Sam and Jo");
    expect(listNames(["Sam", "Jo", "Ali"])).toBe("Sam, Jo and Ali");
  });

  it("splits the list into what's on and what's over, keeping the order", () => {
    const s = (id: string, status: CompSummaryDTO["status"]): CompSummaryDTO => ({ ...comp({ id, status }) });
    const r = splitComps([s("a", "running"), s("b", "scheduled"), s("c", "finished"), s("d", "cancelled")]);
    expect(r.current.map((c) => c.id)).toEqual(["a", "b"]);
    expect(r.past.map((c) => c.id)).toEqual(["c", "d"]);
  });
});

describe("matches", () => {
  it("labels a side by name, as a bye, or by where it comes from", () => {
    expect(sideLabel(side({ name: "Sam" }))).toBe("Sam");
    expect(sideLabel(side({ bye: true }))).toBe("Bye");
    expect(sideLabel(side({ from: "Winner of W1-3" }))).toBe("Winner of W1-3");
    expect(sideLabel(side())).toBe("To be decided");
  });

  it("writes the match line", () => {
    const m = match({ roundName: "Semi-final", a: side({ name: "Sam" }), b: side({ name: "Jo" }) });
    expect(matchLine(m)).toBe("Semi-final · Sam v Jo · race to 2");
  });

  it("says what a match is doing", () => {
    expect(matchState(match({ status: "on_table", table: { id: "t3", name: "Table 3" } }))).toBe("On Table 3");
    expect(matchState(match({ status: "done", walkover: true }))).toBe("w/o");
    expect(matchState(match({ status: "done" }))).toBe("Played");
  });

  it("shows the score only for a match played with frames", () => {
    expect(scoreText(match({ status: "done", a: side({ frames: 2 }), b: side({ frames: 1 }) }))).toBe("2–1");
    expect(scoreText(match({ status: "done", walkover: true }))).toBe("w/o");
    expect(scoreText(match({ status: "done" }))).toBeNull();
    expect(scoreText(match({ status: "on_table", a: side({ frames: 1 }), b: side({ frames: 0 }) }))).toBeNull();
  });

  it("lists ready matches in bracket order", () => {
    const c = comp({
      matches: [
        match({ slot: 1, status: "done" }),
        match({ slot: 2, status: "ready" }),
        match({ round: 2, slot: 1, status: "waiting" }),
        match({ slot: 3, status: "ready" }),
      ],
    });
    expect(readyMatches(c).map((m) => m.id)).toEqual(["W1-2", "W1-3"]);
  });

  it("finds held tables with no match on them", () => {
    const c = comp({
      holds: [
        { tableId: "t1", tableName: "Table 1", matchId: "W1-1" },
        { tableId: "t2", tableName: "Table 2", matchId: null },
      ],
    });
    expect(freeHolds(c).map((h) => h.tableId)).toEqual(["t2"]);
  });
});

describe("holdableTables", () => {
  const floor = (over: Partial<Pick<FloorDTO, "tables" | "sessions" | "compHolds">>) => ({
    tables: [
      { id: "t2", name: "Table 2", sortOrder: 2, active: true },
      { id: "t1", name: "Table 1", sortOrder: 1, active: true },
      { id: "t3", name: "Table 3", sortOrder: 3, active: false },
      { id: "t4", name: "Table 4", sortOrder: 4, active: true },
    ],
    sessions: [],
    compHolds: [],
    ...over,
  });

  it("leaves out tables in use, out of service or already held", () => {
    const f = floor({
      sessions: [makeSession({ currentTableId: "t2" })],
      compHolds: [{ tableId: "t4", compId: "c-2", compName: "Other", match: null }],
    });
    expect(holdableTables(f).map((t) => t.id)).toEqual(["t1"]);
  });

  it("keeps floor order", () => {
    expect(holdableTables(floor({})).map((t) => t.id)).toEqual(["t1", "t2", "t4"]);
  });
});

describe("bracketSections", () => {
  it("makes one untitled section for single elimination, a column per round, byes left out", () => {
    const c = comp({
      format: "single",
      matches: [
        match({ round: 1, slot: 2, status: "ready", roundName: "Quarter-final" }),
        match({ round: 1, slot: 1, status: "bye", roundName: "Quarter-final" }),
        match({ round: 2, slot: 1, roundName: "Semi-final" }),
        match({ round: 3, slot: 1, roundName: "Final" }),
      ],
    });
    const s = bracketSections(c);
    expect(s).toHaveLength(1);
    expect(s[0].title).toBeNull();
    expect(s[0].columns.map((col) => [col.name, col.matches.map((m) => m.id)])).toEqual([
      ["Quarter-final", ["W1-2"]],
      ["Semi-final", ["W2-1"]],
      ["Final", ["W3-1"]],
    ]);
  });

  it("drops a round that is all byes, and the reset final once it isn't needed", () => {
    const c = comp({
      format: "double",
      matches: [
        match({ bracket: "W", round: 1, slot: 1, status: "ready" }),
        match({ bracket: "L", round: 1, slot: 1, status: "bye", roundName: "Losers' round 1" }),
        match({ bracket: "L", round: 2, slot: 1, roundName: "Losers' round 2" }),
        match({ bracket: "GF", round: 1, slot: 1, roundName: "Grand final", status: "done" }),
        match({ bracket: "GF", round: 2, slot: 1, roundName: "Grand final reset", status: "not_needed" }),
      ],
    });
    const s = bracketSections(c);
    expect(s.map((x) => x.title)).toEqual(["Winners", "Losers", "Final"]);
    expect(s[1].columns.map((col) => col.name)).toEqual(["Losers' round 2"]);
    expect(s[2].columns.map((col) => col.name)).toEqual(["Grand final"]);
  });

  it("is empty before the draw", () => {
    expect(bracketSections(comp())).toEqual([]);
  });
});

describe("results", () => {
  it("gives the winner the race and keeps the loser short of it", () => {
    expect(resultBody("a", 2, 1)).toEqual({ winner: "a", aFrames: 2, bFrames: 1 });
    expect(resultBody("b", 3, 0)).toEqual({ winner: "b", aFrames: 0, bFrames: 3 });
    expect(resultBody("b", 3, 7)).toEqual({ winner: "b", aFrames: 2, bFrames: 3 });
    expect(resultBody("a", 2, null)).toEqual({ winner: "a" });
  });

  it("clamps the loser's frames", () => {
    expect(clampLoserFrames(3, -1)).toBe(0);
    expect(clampLoserFrames(3, 5)).toBe(2);
    expect(clampLoserFrames(1, 1)).toBe(0);
  });

  it("reads a played result back for a change", () => {
    expect(resultOf(match({ winner: "b", a: side({ frames: 1 }), b: side({ frames: 2 }) }))).toEqual({ winner: "b", loserFrames: 1 });
    expect(resultOf(match({ winner: "a" }))).toEqual({ winner: "a", loserFrames: null });
    expect(resultOf(match())).toEqual({ winner: null, loserFrames: null });
  });
});

describe("players, fees and the draw", () => {
  it("takes fees only from players in who owe one", () => {
    expect(canTakeFee(player("a"))).toBe(true);
    expect(canTakeFee(player("a", { fee: "on_bill" }))).toBe(false);
    expect(canTakeFee(player("a", { fee: "free" }))).toBe(false);
    expect(canTakeFee(player("a", { withdrawn: true }))).toBe(false);
  });

  it("names players in who haven't paid", () => {
    const c = comp({
      players: [
        player("Sam"),
        player("Jo", { fee: "on_bill" }),
        player("Ali", { fee: "paid" }),
        player("Kim", { fee: "waived" }),
        player("Lee", { withdrawn: true }),
      ],
    });
    expect(unpaidNames(c)).toEqual(["Sam", "Jo"]);
  });

  it("needs 3 players for single and 4 for double", () => {
    const three = [player("a"), player("b"), player("c"), player("d", { withdrawn: true })];
    expect(drawReadiness(comp({ format: "single", players: three }))).toEqual({ ok: true });
    expect(drawReadiness(comp({ format: "double", players: three }))).toEqual({
      ok: false,
      reason: "Double elimination needs at least 4 players. Add 1 more.",
    });
  });

  it("reads who hasn't paid from a fees_unpaid conflict", () => {
    expect(feesUnpaidNames(new ApiError(409, "fees_unpaid", "x", { names: ["Sam", 3, "Jo"] }))).toEqual(["Sam", "Jo"]);
    expect(feesUnpaidNames(new ApiError(409, "fees_unpaid", "x"))).toEqual([]);
    expect(feesUnpaidNames(new ApiError(409, "conflict", "x"))).toBeNull();
  });

  it("offers Finish once there's a champion and nothing is on a table", () => {
    const done = comp({ status: "running", winnerName: "Sam", matches: [match({ status: "done" })] });
    expect(canFinish(done)).toBe(true);
    expect(canFinish({ ...done, winnerName: null })).toBe(false);
    expect(canFinish({ ...done, matches: [match({ status: "on_table" })] })).toBe(false);
    expect(canFinish({ ...done, status: "finished" })).toBe(false);
  });

  it("checks a display name", () => {
    expect(checkPlayerName("  Big  Dave ")).toEqual({ ok: true, name: "Big Dave" });
    expect(checkPlayerName("")).toEqual({ ok: false, error: null });
    expect(checkPlayerName("x".repeat(31)).ok).toBe(false);
  });
});

describe("prizes", () => {
  it("takes 5c steps from 5c to $10,000", () => {
    expect(checkPrizeAmount("50")).toEqual({ ok: true, amountCents: 5000 });
    expect(checkPrizeAmount("")).toEqual({ ok: false, error: null });
    expect(checkPrizeAmount("0.03").ok).toBe(false);
    expect(checkPrizeAmount("0").ok).toBe(false);
    expect(checkPrizeAmount("10000.05").ok).toBe(false);
    expect(checkPrizeAmount("abc").ok).toBe(false);
  });

  it("suggests the next place and who finished there", () => {
    const c = comp({
      placings: [
        { place: 1, playerIds: ["sam"], names: ["Sam"] },
        { place: 2, playerIds: ["jo"], names: ["Jo"] },
        { place: 3, playerIds: ["ali", "kim"], names: ["Ali", "Kim"] },
      ],
      prizes: [
        { id: "p1", place: 1, playerId: "sam", playerName: "Sam", amountCents: 5000, at: "x", byName: "Ana", voided: false },
        { id: "p2", place: 2, playerId: "jo", playerName: "Jo", amountCents: 2000, at: "x", byName: "Ana", voided: true },
      ],
    });
    expect(nextPrizePlace(c)).toBe(2);
    expect(suggestedPrizePlayer(c, 2)).toBe("jo");
    expect(suggestedPrizePlayer(c, 1)).toBeNull();
    expect(suggestedPrizePlayer(c, 3)).toBeNull();
    expect(nextPrizePlace(comp())).toBe(1);
  });
});

describe("the set-up form", () => {
  it("starts tonight at 7pm in the venue's time", () => {
    const f = newCompForm("2026-12-04T02:00:00.000Z", TZ); // 1pm Fri 4 Dec in Sydney
    expect(f).toMatchObject({ startsLocal: "2026-12-04T19:00", format: "single", raceTo: 2, finalRaceTo: 3, gfReset: true, fee: "", listed: true });
  });

  it("turns the form into what the API takes", () => {
    const f = { ...newCompForm("2026-12-04T02:00:00.000Z", TZ), name: " Friday  9-ball ", fee: "10" };
    expect(checkCompForm(f, TZ)).toEqual({
      ok: true,
      input: {
        name: "Friday 9-ball",
        startsAt: "2026-12-04T08:00:00.000Z",
        format: "single",
        raceTo: 2,
        finalRaceTo: 3,
        gfReset: false,
        entryFeeCents: 1000,
        listed: true,
      },
    });
  });

  it("treats a blank fee as free, and refuses a bad one", () => {
    const f = { ...newCompForm("2026-12-04T02:00:00.000Z", TZ), name: "x" };
    const c = checkCompForm(f, TZ);
    expect(c.ok && c.input.entryFeeCents).toBe(0);
    expect(checkCompForm({ ...f, fee: "1000.01" }, TZ).ok).toBe(false);
    expect(checkCompForm({ ...f, fee: "ten" }, TZ).ok).toBe(false);
    expect(checkCompForm({ ...f, raceTo: 16 }, TZ).ok).toBe(false);
    expect(checkCompForm({ ...f, name: "" }, TZ)).toEqual({ ok: false, error: null });
  });

  it("sends only what changed, and once drawn only what may change", () => {
    const c = comp({ startsAt: "2026-12-04T08:00:00.000Z", format: "single", entryFeeCents: 1000 });
    const f = compFormFrom(c, TZ);
    const same = checkCompForm(f, TZ, c.startsAt);
    expect(same.ok && compChanges(c, same.input, false)).toEqual({});
    const edited = checkCompForm({ ...f, name: "New name", fee: "15", raceTo: 3, format: "double" }, TZ, c.startsAt);
    expect(edited.ok && compChanges(c, edited.input, false)).toEqual({
      name: "New name",
      raceTo: 3,
      format: "double",
      gfReset: true,
      entryFeeCents: 1500,
    });
    expect(edited.ok && compChanges(c, edited.input, true)).toEqual({ name: "New name", raceTo: 3 });
  });
});

describe("whether an open confirm still applies", () => {
  const drawn = comp({ status: "running", matches: [match({ status: "ready" })], canRedraw: true });

  it("keeps 'Draw with fees unpaid?' only until someone draws", () => {
    expect(drawDialogApplies("unpaid", comp())).toBe(true);
    expect(drawDialogApplies("unpaid", drawn)).toBe(false);
  });

  it("keeps Redraw and Undo draw only while the draw can change", () => {
    expect(drawDialogApplies("redraw", drawn)).toBe(true);
    expect(drawDialogApplies("undo", drawn)).toBe(true);
    expect(drawDialogApplies("redraw", { ...drawn, canRedraw: false })).toBe(false);
    expect(drawDialogApplies("undo", comp())).toBe(false);
    expect(drawDialogApplies("redraw", { ...drawn, status: "cancelled" })).toBe(false);
  });

  it("keeps Waive while the player still owes, and Withdraw while they're in", () => {
    const c = comp({ players: [player("sam"), player("jo", { fee: "on_bill" }), player("ali", { withdrawn: true })] });
    expect(playerDialogApplies("waive", "sam", c)).toBe(true);
    expect(playerDialogApplies("waive", "jo", c)).toBe(false);
    expect(playerDialogApplies("withdraw", "jo", c)).toBe(true);
    expect(playerDialogApplies("withdraw", "ali", c)).toBe(false);
    expect(playerDialogApplies("withdraw", "nobody", c)).toBe(false);
    expect(playerDialogApplies("withdraw", "sam", { ...c, status: "finished" })).toBe(false);
  });

  it("keeps a result dialog while its match is in the draw that stands", () => {
    expect(matchInDraw("W1-1", drawn)).toBe(true);
    expect(matchInDraw("W1-1", { ...drawn, matches: [match({ id: "other" })] })).toBe(false);
    expect(matchInDraw("W1-1", { ...drawn, status: "finished" })).toBe(false);
  });
});
