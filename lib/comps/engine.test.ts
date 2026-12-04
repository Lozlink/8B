import { describe, expect, it } from "vitest";
import {
  applyWithdrawals,
  BracketError,
  buildBracket,
  canChangeResult,
  champion,
  changeResult,
  isComplete,
  placings,
  recordResult,
  startBracket,
} from "./index";
import type { Bracket, BracketErrorCode, CompFormat, MatchResult, MatchState, Side } from "./index";
import { deepFreeze, describeState, key, lockedSet, playerIds, putOnTable, stateOf } from "./bracket-fixture";

function expectBracketError(fn: () => unknown, code: BracketErrorCode): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BracketError);
    expect((e as BracketError).code).toBe(code);
    return;
  }
  throw new Error(`expected BracketError(${code})`);
}

/** A comp drawn with p1 as seed 1, p2 as seed 2… so the pairings below can be read off the shape. */
function draw(players: number, format: CompFormat, gfReset = true): { bracket: Bracket; states: MatchState[] } {
  const bracket = deepFreeze(buildBracket({ players, format, gfReset }));
  return { bracket, states: deepFreeze(startBracket(bracket, deepFreeze(playerIds(players)))) };
}

const win = (winner: Side, aFrames: number | null = null, bFrames: number | null = null): MatchResult => ({
  winner,
  aFrames,
  bFrames,
});

/** Records results in order; each one is [code, winner]. Frames are 2–1 to the winner. */
function play(bracket: Bracket, states: readonly MatchState[], results: [string, Side][], withdrawn?: string[]): MatchState[] {
  let s: MatchState[] = [...states];
  for (const [code, side] of results) {
    const result = side === "a" ? win("a", 2, 1) : win("b", 1, 2);
    s = deepFreeze(recordResult(bracket, s, key(code), result, withdrawn ? lockedSet(withdrawn) : undefined));
  }
  return s;
}

const lines = (states: readonly MatchState[]): string[] => states.map(describeState);
const line = (states: readonly MatchState[], code: string): string => describeState(stateOf(states, code));

describe("startBracket", () => {
  it("single, n = 3: seed 1 has a bye into the final", () => {
    const { states } = draw(3, "single");
    expect(lines(states)).toEqual(["W1-1 p1 v bye: bye a", "W1-2 p2 v p3: ready", "W2-1 p1 v ?: waiting"]);
  });

  it("single, n = 5: three byes, settled into round 2", () => {
    const { states } = draw(5, "single");
    expect(lines(states)).toEqual([
      "W1-1 p1 v bye: bye a",
      "W1-2 p4 v p5: ready",
      "W1-3 p2 v bye: bye a",
      "W1-4 p3 v bye: bye a",
      "W2-1 p1 v ?: waiting",
      "W2-2 p2 v p3: ready",
      "W3-1 ? v ?: waiting",
    ]);
  });

  it("single, n = 8: no byes", () => {
    const { states } = draw(8, "single");
    expect(states.filter((s) => s.status === "ready").map((s) => describeState(s))).toEqual([
      "W1-1 p1 v p8: ready",
      "W1-2 p4 v p5: ready",
      "W1-3 p2 v p7: ready",
      "W1-4 p3 v p6: ready",
    ]);
  });

  it("double, n = 5: byes carry into the losers' bracket, and bye v bye sends a bye on", () => {
    const { states } = draw(5, "double");
    expect(lines(states)).toEqual([
      "W1-1 p1 v bye: bye a",
      "W1-2 p4 v p5: ready",
      "W1-3 p2 v bye: bye a",
      "W1-4 p3 v bye: bye a",
      "W2-1 p1 v ?: waiting",
      "W2-2 p2 v p3: ready",
      "W3-1 ? v ?: waiting",
      "L1-1 bye v ?: waiting",
      "L1-2 bye v bye: bye",
      "L2-1 ? v ?: waiting",
      "L2-2 bye v ?: waiting",
      "L3-1 ? v ?: waiting",
      "L4-1 ? v ?: waiting",
      "GF1-1 ? v ?: waiting",
      "GF2-1 ? v ?: waiting",
    ]);
  });

  it("every state is fresh, with no frames, and no walkovers", () => {
    const { bracket, states } = draw(6, "double");
    expect(states).toHaveLength(bracket.matches.length);
    states.forEach((s, i) => {
      expect(s.key).toEqual(bracket.matches[i].key);
      expect(s.key).not.toBe(bracket.matches[i].key);
      expect([s.aFrames, s.bFrames, s.walkover]).toEqual([null, null, false]);
    });
  });

  it("refuses the wrong number of players, a repeated id or a blank one", () => {
    const bracket = buildBracket({ players: 4, format: "single", gfReset: false });
    expectBracketError(() => startBracket(bracket, ["a", "b", "c"]), "bad_players");
    expectBracketError(() => startBracket(bracket, ["a", "b", "c", "d", "e"]), "bad_players");
    expectBracketError(() => startBracket(bracket, ["a", "b", "c", "a"]), "bad_players");
    expectBracketError(() => startBracket(bracket, ["a", "b", "c", ""]), "bad_players");
  });
});

describe("recordResult", () => {
  it("single, n = 5: winners move on, the final opens, the champion is decided", () => {
    const { bracket, states } = draw(5, "single");
    const s1 = deepFreeze(recordResult(bracket, states, key("W1-2"), win("b", 0, 2)));
    expect(stateOf(s1, "W1-2")).toMatchObject({ status: "done", winner: "b", aFrames: 0, bFrames: 2, walkover: false });
    expect(line(s1, "W2-1")).toBe("W2-1 p1 v p5: ready");
    expect(placings(bracket, s1)).toEqual([{ place: 5, playerIds: ["p4"] }]);

    const s2 = play(bracket, s1, [
      ["W2-2", "a"],
      ["W2-1", "b"],
    ]);
    expect(line(s2, "W3-1")).toBe("W3-1 p5 v p2: ready");
    expect(isComplete(bracket, s2)).toBe(false);
    expect(champion(bracket, s2)).toBeNull();
    expect(placings(bracket, s2)).toEqual([
      { place: 3, playerIds: ["p1", "p3"] },
      { place: 5, playerIds: ["p4"] },
    ]);

    const s3 = play(bracket, s2, [["W3-1", "b"]]);
    expect(isComplete(bracket, s3)).toBe(true);
    expect(champion(bracket, s3)).toBe("p2");
    expect(placings(bracket, s3)).toEqual([
      { place: 1, playerIds: ["p2"] },
      { place: 2, playerIds: ["p5"] },
      { place: 3, playerIds: ["p1", "p3"] },
      { place: 5, playerIds: ["p4"] },
    ]);
  });

  it("double, n = 4: the losers' bracket, then a reset final when the losers' side wins", () => {
    const { bracket, states } = draw(4, "double");
    const s1 = play(bracket, states, [
      ["W1-1", "a"], // p1 beats p4
      ["W1-2", "b"], // p3 beats p2
    ]);
    expect(line(s1, "W2-1")).toBe("W2-1 p1 v p3: ready");
    expect(line(s1, "L1-1")).toBe("L1-1 p4 v p2: ready");
    expect(placings(bracket, s1)).toEqual([]);

    const s2 = play(bracket, s1, [
      ["L1-1", "b"], // p4 out
      ["W2-1", "b"], // p1 drops into the losers' final
    ]);
    expect(line(s2, "L2-1")).toBe("L2-1 p2 v p1: ready");
    expect(line(s2, "GF1-1")).toBe("GF1-1 p3 v ?: waiting");
    expect(placings(bracket, s2)).toEqual([{ place: 4, playerIds: ["p4"] }]);

    const s3 = play(bracket, s2, [["L2-1", "b"]]);
    expect(line(s3, "GF1-1")).toBe("GF1-1 p3 v p1: ready");
    expect(line(s3, "GF2-1")).toBe("GF2-1 ? v ?: waiting");

    // The losers' side wins the first final: same two players again, same sides.
    const reset = play(bracket, s3, [["GF1-1", "b"]]);
    expect(line(reset, "GF2-1")).toBe("GF2-1 p3 v p1: ready");
    expect(isComplete(bracket, reset)).toBe(false);
    expect(placings(bracket, reset)).toEqual([
      { place: 3, playerIds: ["p2"] },
      { place: 4, playerIds: ["p4"] },
    ]);
    const after = play(bracket, reset, [["GF2-1", "a"]]);
    expect(champion(bracket, after)).toBe("p3");
    expect(placings(bracket, after).map((p) => [p.place, p.playerIds])).toEqual([
      [1, ["p3"]],
      [2, ["p1"]],
      [3, ["p2"]],
      [4, ["p4"]],
    ]);

    // The winners' side wins the first final: no reset.
    const noReset = play(bracket, s3, [["GF1-1", "a"]]);
    expect(line(noReset, "GF2-1")).toBe("GF2-1 ? v ?: not_needed");
    expect(champion(bracket, noReset)).toBe("p3");
    expect(placings(bracket, noReset)[1]).toEqual({ place: 2, playerIds: ["p1"] });
  });

  it("double, reset off: whoever wins the grand final is champion", () => {
    const { bracket, states } = draw(4, "double", false);
    const s = play(bracket, states, [
      ["W1-1", "a"],
      ["W1-2", "a"],
      ["W2-1", "a"],
      ["L1-1", "a"],
      ["L2-1", "a"],
      ["GF1-1", "b"],
    ]);
    expect(states.some((x) => x.key.bracket === "GF" && x.key.round === 2)).toBe(false);
    // p4 beat p3 and p2 in the losers' bracket, then took the only final.
    expect(champion(bracket, s)).toBe("p4");
    expect(placings(bracket, s).slice(0, 2)).toEqual([
      { place: 1, playerIds: ["p4"] },
      { place: 2, playerIds: ["p1"] },
    ]);
  });

  it("double, n = 6: the right places for out-in-the-same-round players", () => {
    const { bracket, states } = draw(6, "double");
    let s: MatchState[] = states;
    for (let guard = 0; guard < 50 && !isComplete(bracket, s); guard++) {
      const next = s.find((x) => x.status === "ready");
      if (!next) break;
      s = play(bracket, s, [[`${next.key.bracket}${next.key.round}-${next.key.slot}`, "a"]]);
    }
    expect(isComplete(bracket, s)).toBe(true);
    expect(placings(bracket, s).map((p) => [p.place, p.playerIds.length])).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 2],
    ]);
  });

  it("accepts a match on a table, and keeps other tables as they are", () => {
    const { bracket, states } = draw(4, "single");
    const tabled = deepFreeze(putOnTable(putOnTable(states, "W1-1"), "W1-2"));
    const s1 = deepFreeze(recordResult(bracket, tabled, key("W1-2"), win("a", 2, 0)));
    expect(stateOf(s1, "W1-1").status).toBe("on_table");
    expect(stateOf(s1, "W1-2").status).toBe("done");
    const s2 = recordResult(bracket, s1, key("W1-1"), win("b", 1, 2));
    expect(line(s2, "W2-1")).toBe("W2-1 p4 v p2: ready");
  });

  it("refuses a match that is waiting, done, a bye, or not in the bracket", () => {
    const { bracket, states } = draw(5, "double");
    expectBracketError(() => recordResult(bracket, states, key("W2-1"), win("a")), "not_playable");
    expectBracketError(() => recordResult(bracket, states, key("W1-1"), win("a")), "not_playable");
    expectBracketError(() => recordResult(bracket, states, key("L1-2"), win("a")), "not_playable");
    const s = play(bracket, states, [["W1-2", "a"]]);
    expectBracketError(() => recordResult(bracket, s, key("W1-2"), win("b")), "not_playable");
    expectBracketError(() => recordResult(bracket, s, key("W4-1"), win("a")), "unknown_match");
    expectBracketError(() => recordResult(bracket, s, key("L1-3"), win("a")), "unknown_match");
    const single = draw(4, "single");
    expectBracketError(() => recordResult(single.bracket, single.states, key("GF1-1"), win("a")), "unknown_match");
  });
});

describe("withdrawals", () => {
  it("before play: a walkover for the opponent, with no frames", () => {
    const { bracket, states } = draw(4, "single");
    const s = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p4"])));
    expect(stateOf(s, "W1-1")).toMatchObject({ status: "done", winner: "a", walkover: true, aFrames: null, bFrames: null });
    expect(line(s, "W2-1")).toBe("W2-1 p1 v ?: waiting");
    expect(placings(bracket, s)).toEqual([{ place: 3, playerIds: ["p4"] }]);
  });

  it("every later match they reach is a walkover too, once the opponent is known", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = play(bracket, states, [["W1-1", "a"]]);
    const s2 = deepFreeze(applyWithdrawals(bracket, s1, lockedSet(["p1"])));
    // The result they played stands.
    expect(stateOf(s2, "W1-1")).toMatchObject({ status: "done", winner: "a", walkover: false, aFrames: 2, bFrames: 1 });
    expect(line(s2, "W2-1")).toBe("W2-1 p1 v ?: waiting");
    const s3 = play(bracket, s2, [["W1-2", "b"]], ["p1"]);
    expect(line(s3, "W2-1")).toBe("W2-1 p1 v p3: done b wo");
    expect(champion(bracket, s3)).toBe("p3");
    expect(placings(bracket, s3).map((p) => [p.place, p.playerIds])).toEqual([
      [1, ["p3"]],
      [2, ["p1"]],
      [3, ["p4", "p2"]],
    ]);
  });

  it("withdrawn v bye: the withdrawn player goes through and concedes the next match", () => {
    const { bracket, states } = draw(3, "single");
    const s1 = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p1"])));
    expect(line(s1, "W1-1")).toBe("W1-1 p1 v bye: bye a");
    const s2 = play(bracket, s1, [["W1-2", "b"]], ["p1"]);
    expect(line(s2, "W2-1")).toBe("W2-1 p1 v p3: done b wo");
    expect(champion(bracket, s2)).toBe("p3");
  });

  it("both withdrawn: side a goes through, still withdrawn", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p1", "p4"])));
    expect(line(s1, "W1-1")).toBe("W1-1 p1 v p4: done a wo");
    const s2 = play(bracket, s1, [["W1-2", "a"]], ["p1", "p4"]);
    expect(line(s2, "W2-1")).toBe("W2-1 p1 v p2: done b wo");
  });

  it("double: they drop into the losers' bracket and concede there as well", () => {
    const { bracket, states } = draw(4, "double");
    const s1 = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p4"])));
    expect(line(s1, "W1-1")).toBe("W1-1 p1 v p4: done a wo");
    expect(line(s1, "L1-1")).toBe("L1-1 p4 v ?: waiting");
    const s2 = play(bracket, s1, [["W1-2", "a"]], ["p4"]);
    expect(line(s2, "L1-1")).toBe("L1-1 p4 v p3: done b wo");
    expect(placings(bracket, s2)).toEqual([{ place: 4, playerIds: ["p4"] }]);
  });

  it("a match on a table comes back done; an unrelated table stays on", () => {
    const { bracket, states } = draw(8, "single");
    const tabled = deepFreeze(putOnTable(putOnTable(states, "W1-1"), "W1-2"));
    const s = applyWithdrawals(bracket, tabled, lockedSet(["p8"]));
    expect(line(s, "W1-1")).toBe("W1-1 p1 v p8: done a wo");
    expect(stateOf(s, "W1-2").status).toBe("on_table");
  });

  it("a walkover stands when its winner withdraws later, and so does what they played since", () => {
    const { bracket, states } = draw(8, "single");
    // p8 withdraws: p1 gets W1-1. p1 then beats p4 in W2-1, and only then withdraws too.
    const s1 = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p8"])));
    const s2 = play(bracket, s1, [
      ["W1-2", "b"],
      ["W2-1", "a"],
    ]);
    expect(line(s2, "W2-1")).toBe("W2-1 p1 v p5: done a");
    const s3 = applyWithdrawals(bracket, s2, lockedSet(["p8", "p1"]));
    // Not re-decided as "both withdrawn, side a": W1-1 was already p1's.
    expect(line(s3, "W1-1")).toBe("W1-1 p1 v p8: done a wo");
    expect(stateOf(s3, "W2-1")).toEqual(stateOf(s2, "W2-1"));
    expect(line(s3, "W3-1")).toBe("W3-1 p1 v ?: waiting");
  });

  it("someone who already conceded stays withdrawn even if the set leaves them out", () => {
    const { bracket, states } = draw(4, "double");
    const s1 = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p4"])));
    const s2 = play(bracket, s1, [["W1-2", "a"]]);
    expect(line(s2, "L1-1")).toBe("L1-1 p4 v p3: done b wo");
    expect(line(applyWithdrawals(bracket, s2, new Set()), "L1-1")).toBe("L1-1 p4 v p3: done b wo");
  });
});

describe("states in another order", () => {
  it("are matched up by key, and the answer comes back in bracket order", () => {
    const { bracket, states } = draw(6, "double");
    const s1 = play(bracket, states, [
      ["W1-2", "a"],
      ["W1-4", "b"],
      ["W2-2", "a"],
    ]);
    const reversed = deepFreeze([...s1].reverse());
    const result = win("b", 1, 2);
    expect(recordResult(bracket, reversed, key("W2-1"), result)).toEqual(recordResult(bracket, s1, key("W2-1"), result));
    expect(applyWithdrawals(bracket, reversed, lockedSet(["p3"]))).toEqual(applyWithdrawals(bracket, s1, lockedSet(["p3"])));
    expect(canChangeResult(bracket, reversed, key("W1-2"))).toBe(canChangeResult(bracket, s1, key("W1-2")));
    expect(changeResult(bracket, reversed, key("W2-2"), win("b"))).toEqual(changeResult(bracket, s1, key("W2-2"), win("b")));
    expect(placings(bracket, reversed)).toEqual(placings(bracket, s1));
  });

  it("a missing state reads as not known yet", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = play(bracket, states, [["W1-1", "a"]]);
    const withoutFirst = s1.filter((s) => !(s.key.round === 1 && s.key.slot === 1));
    const next = recordResult(bracket, withoutFirst, key("W1-2"), win("a"));
    expect(next).toHaveLength(bracket.matches.length);
    expect(line(next, "W1-1")).toBe("W1-1 ? v ?: waiting");
    expect(line(next, "W2-1")).toBe("W2-1 ? v p2: waiting");
  });
});

describe("changeResult", () => {
  it("with nothing after it played, it is as if the new result had been recorded first", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = play(bracket, states, [
      ["W1-1", "a"],
      ["W1-2", "a"],
    ]);
    expect(canChangeResult(bracket, s1, key("W1-1"))).toBe(true);
    const changed = changeResult(bracket, s1, key("W1-1"), win("b", 1, 2));
    const direct = play(bracket, states, [
      ["W1-1", "b"],
      ["W1-2", "a"],
    ]);
    expect(changed).toEqual(direct);
    expect(line(changed, "W2-1")).toBe("W2-1 p4 v p2: ready");
  });

  it("can change just the frames", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = play(bracket, states, [["W1-1", "a"]]);
    const s2 = changeResult(bracket, s1, key("W1-1"), win("a", 3, 0));
    expect(stateOf(s2, "W1-1")).toMatchObject({ winner: "a", aFrames: 3, bFrames: 0 });
  });

  it("is refused once a match it fed is on a table or played", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = play(bracket, states, [
      ["W1-1", "a"],
      ["W1-2", "a"],
    ]);
    const tabled = deepFreeze(putOnTable(s1, "W2-1"));
    expect(canChangeResult(bracket, tabled, key("W1-1"))).toBe(false);
    expectBracketError(() => changeResult(bracket, tabled, key("W1-1"), win("b")), "later_played");
    const played = play(bracket, tabled, [["W2-1", "a"]]);
    expect(canChangeResult(bracket, played, key("W1-2"))).toBe(false);
    expectBracketError(() => changeResult(bracket, played, key("W1-2"), win("b")), "later_played");
    // The final itself fed nothing, so it can still be changed.
    expect(canChangeResult(bracket, played, key("W2-1"))).toBe(true);
    expect(champion(bracket, changeResult(bracket, played, key("W2-1"), win("b")))).toBe("p2");
  });

  it("the loser's path counts too", () => {
    const { bracket, states } = draw(4, "double");
    const s1 = play(bracket, states, [
      ["W1-1", "a"],
      ["W1-2", "a"],
      ["L1-1", "a"],
    ]);
    expect(canChangeResult(bracket, s1, key("W1-1"))).toBe(false);
    expect(canChangeResult(bracket, s1, key("L1-1"))).toBe(true);
  });

  it("walkovers after it don't block it, and are re-settled", () => {
    const { bracket, states } = draw(4, "single");
    const s1 = play(bracket, states, [
      ["W1-1", "a"],
      ["W1-2", "b"],
    ]);
    const s2 = deepFreeze(applyWithdrawals(bracket, s1, lockedSet(["p3"])));
    expect(line(s2, "W2-1")).toBe("W2-1 p1 v p3: done a wo");
    expect(canChangeResult(bracket, s2, key("W1-1"))).toBe(true);
    const s3 = changeResult(bracket, s2, key("W1-1"), win("b"), lockedSet(["p3"]));
    expect(line(s3, "W2-1")).toBe("W2-1 p4 v p3: done a wo");
    // Without the set, the walkover p3 conceded still tells the engine they withdrew.
    expect(line(changeResult(bracket, s2, key("W1-1"), win("b")), "W2-1")).toBe("W2-1 p4 v p3: done a wo");
    // Changing the match the withdrawn player won brings the final back to life.
    expect(line(changeResult(bracket, s2, key("W1-2"), win("a"), lockedSet(["p3"])), "W2-1")).toBe(
      "W2-1 p1 v p2: ready",
    );
  });

  it("byes after it don't block it, but a played match beyond a bye does", () => {
    const { bracket, states } = draw(5, "double");
    const s1 = play(bracket, states, [
      ["W1-2", "b"], // p5 beats p4; p4 gets the L1-1 bye
      ["W2-2", "a"], // p2 beats p3; p3 drops into L2-1
    ]);
    expect(line(s1, "L1-1")).toBe("L1-1 bye v p4: bye b");
    expect(line(s1, "L2-1")).toBe("L2-1 p4 v p3: ready");
    expect(canChangeResult(bracket, s1, key("W1-2"))).toBe(true);
    const changed = changeResult(bracket, s1, key("W1-2"), win("a"));
    expect(line(changed, "L1-1")).toBe("L1-1 bye v p5: bye b");
    expect(line(changed, "L2-1")).toBe("L2-1 p5 v p3: ready");
    expect(line(changed, "W2-1")).toBe("W2-1 p1 v p4: ready");

    const s2 = play(bracket, s1, [["L2-1", "a"]]);
    expect(canChangeResult(bracket, s2, key("W1-2"))).toBe(false);
    expectBracketError(() => changeResult(bracket, s2, key("W1-2"), win("a")), "later_played");
  });

  it("the first grand final can be changed until the reset starts", () => {
    const { bracket, states } = draw(4, "double");
    const s1 = play(bracket, states, [
      ["W1-1", "a"],
      ["W1-2", "a"],
      ["W2-1", "a"],
      ["L1-1", "a"],
      ["L2-1", "a"],
      ["GF1-1", "b"],
    ]);
    expect(line(s1, "GF2-1")).toBe("GF2-1 p1 v p4: ready");
    expect(canChangeResult(bracket, s1, key("GF1-1"))).toBe(true);
    const s2 = changeResult(bracket, s1, key("GF1-1"), win("a"));
    expect(line(s2, "GF2-1")).toBe("GF2-1 ? v ?: not_needed");
    expect(champion(bracket, s2)).toBe("p1");
    expect(canChangeResult(bracket, putOnTable(s1, "GF2-1"), key("GF1-1"))).toBe(false);
  });

  it("only a played result can be changed", () => {
    const { bracket, states } = draw(5, "double");
    const s = deepFreeze(applyWithdrawals(bracket, states, lockedSet(["p5"])));
    expect(line(s, "W1-2")).toBe("W1-2 p4 v p5: done a wo");
    for (const code of ["W1-1", "W1-2", "W2-2", "W2-1", "L1-2"]) {
      expect(canChangeResult(bracket, s, key(code))).toBe(false);
      expectBracketError(() => changeResult(bracket, s, key(code), win("a")), "not_playable");
    }
    expectBracketError(() => canChangeResult(bracket, s, key("W9-1")), "unknown_match");
    expectBracketError(() => changeResult(bracket, s, key("W9-1"), win("a")), "unknown_match");
  });
});
