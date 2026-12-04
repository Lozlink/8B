import { describe, expect, it } from "vitest";
import { buildBracket, champion, isComplete, matchCode, placings, startBracket } from "./index";
import type { Bracket, MatchState } from "./index";
import {
  checkPosition,
  deepFreeze,
  fieldSizes,
  isLive,
  isPlayedState as isPlayed,
  loserId,
  ok,
  playerIds,
  replay,
  runComp,
  sameState,
  seeded,
  seedsFor,
  shuffleIds,
  sidePlayer,
  stateOf,
  VARIANTS,
  winnerId,
} from "./bracket-fixture";
import type { Run, Step } from "./bracket-fixture";

/*
 * Property tests: every field size for both formats, many random draws and random winners each.
 * The random source is seeded, so a failure names the (n, seed) that reproduces it. Changing a
 * result has its own file (changes.test.ts) so the two run side by side.
 */

const roundsOf = (b: Bracket): number => Math.log2(b.size);
const same = (x: unknown, y: unknown): boolean => JSON.stringify(x) === JSON.stringify(y);

/** Losses per player, walkovers included (a bye is nobody's loss). */
function lossCounts(states: readonly MatchState[]): Map<string, number> {
  const losses = new Map<string, number>();
  for (const s of states) {
    const l = loserId(s);
    if (l !== null) losses.set(l, (losses.get(l) ?? 0) + 1);
  }
  return losses;
}

/** The places and how many share each, worked out from the draw's byes. */
function expectedGroups(bracket: Bracket): [number, number][] {
  const n = bracket.players;
  const S = bracket.size;
  const k = roundsOf(bracket);
  const groups: [number, number][] = [
    [1, 1],
    [2, 1],
  ];
  if (bracket.format === "single") {
    for (let r = k - 1; r >= 1; r--) groups.push([S / 2 ** r + 1, r === 1 ? n - S / 2 : S / 2 ** r]);
    return groups;
  }
  // W1 slot s has a bye when the seed on its b side is above n. A losers' round 1 match with a
  // bye in it knocks nobody out; a losers' round 2 match does only when both W1 matches had players.
  const w1Bye = bracket.matches
    .filter((m) => m.key.bracket === "W" && m.key.round === 1)
    .map((m) => m.b.kind === "seed" && m.b.seed > n);
  const pairs = Array.from({ length: S / 4 }, (_, i) => [w1Bye[2 * i], w1Bye[2 * i + 1]]);
  const l1Byes = pairs.filter(([x, y]) => x || y).length;
  const l2Byes = pairs.filter(([x, y]) => x && y).length;
  let place = 3;
  for (let j = 2 * (k - 1); j >= 1; j--) {
    const width = S / 2 ** (Math.ceil(j / 2) + 1);
    const out = width - (j === 1 ? l1Byes : j === 2 ? l2Byes : 0);
    if (out > 0) groups.push([place, out]);
    place += width;
  }
  return groups;
}

/** Checks a finished comp. */
function checkFinished(run: Run, withdrawals: boolean): void {
  const { bracket, states, withdrawn } = run;
  const n = bracket.players;
  const ids = playerIds(n);
  expect(isComplete(bracket, states)).toBe(true);
  const champ = champion(bracket, states) as string;
  expect(ids).toContain(champ);
  expect(states.some(isLive)).toBe(false);
  if (withdrawals) expect(withdrawn.has(champ)).toBe(false);

  if (!withdrawals) {
    const played = states.filter(isPlayed).length;
    const resetPlayed = states.some((s) => s.key.bracket === "GF" && s.key.round === 2 && isPlayed(s));
    if (bracket.format === "single") expect(played).toBe(n - 1);
    else expect(played).toBe(resetPlayed ? 2 * n - 1 : 2 * n - 2);
  }

  // Everybody is knocked out once (single) or twice (double), except the champion; and in double
  // without a reset, the winners' side player who lost the only final.
  const losses = lossCounts(states);
  const first = bracket.format === "double" ? stateOf(states, "GF1-1") : null;
  const oneLossRunnerUp = first && !bracket.gfReset && first.winner === "b" ? loserId(first) : null;
  const wrong = ids.filter((id) => {
    const got = losses.get(id) ?? 0;
    if (bracket.format === "single") return got !== (id === champ ? 0 : 1);
    if (id === champ) return got > 1;
    return got !== (id === oneLossRunnerUp ? 1 : 2);
  });
  expect(wrong).toEqual([]);
  expect([...losses.keys()].filter((id) => !ids.includes(id))).toEqual([]);

  // Places cover everyone exactly once, in the right group sizes.
  const places = placings(bracket, states);
  expect(places.flatMap((p) => p.playerIds).sort()).toEqual([...ids].sort());
  expect(places.map((p) => [p.place, p.playerIds.length])).toEqual(expectedGroups(bracket));
  expect(places[0].playerIds).toEqual([champ]);
}

/**
 * A player dropping in from winners' round r (below the winners' final) never meets, in that
 * drop-in round, the player they beat in winners' round r − 1.
 */
function immediateRematches(bracket: Bracket, states: readonly MatchState[]): string[] {
  if (bracket.format !== "double") return [];
  const k = roundsOf(bracket);
  const beat = new Set<string>();
  for (const s of states) {
    if (s.key.bracket === "W" && s.status === "done") beat.add(`${s.key.round}:${winnerId(s)}>${loserId(s)}`);
  }
  const found: string[] = [];
  for (const s of states) {
    if (s.key.bracket !== "L" || s.key.round % 2 !== 0) continue;
    const r = s.key.round / 2 + 1;
    const settled = sidePlayer(s, "a");
    const dropped = sidePlayer(s, "b");
    if (r < k && beat.has(`${r - 1}:${dropped}>${settled}`)) found.push(matchCode(s.key));
  }
  return found;
}

/**
 * The per-step check, plus what only shows across a step: a decided match (played or walkover)
 * never changes, a table touches only its match, and a walkover given in this step between two
 * withdrawn players goes to side a (one given earlier stands, whoever has withdrawn since).
 */
function stepChecker(): (bracket: Bracket, states: readonly MatchState[], step: Step, withdrawn: ReadonlySet<string>) => void {
  let before: readonly MatchState[] | null = null;
  return (bracket, states, step, withdrawn) => {
    checkPosition(bracket, states, withdrawn);
    const prev = before;
    const tabled = step.kind === "table" ? step.code : null;
    states.forEach((s, i) => {
      const was = prev ? prev[i] : null;
      if (was && was.status === "done") ok(sameState(s, was), `${matchCode(s.key)}: a decided match changed`);
      if (was && tabled !== null) {
        ok(sameState(s, was) === (matchCode(s.key) !== tabled), `table on ${tabled} changed ${matchCode(s.key)}`);
      }
      const isNew = !was || was.status !== "done";
      if (isNew && s.status === "done" && s.walkover) {
        const both = withdrawn.has(sidePlayer(s, "a") ?? "") && withdrawn.has(sidePlayer(s, "b") ?? "");
        ok(!both || s.winner === "a", `${matchCode(s.key)}: both withdrawn, side a goes through`);
      }
    });
    before = states;
  };
}

describe.each(VARIANTS)("$label: every field size", ({ format, gfReset }) => {
  it.each(fieldSizes(format))("n = %i: the draw", (n) => {
    const bracket = deepFreeze(buildBracket({ players: n, format, gfReset }));
    const random = seeded(n);
    for (let t = 0; t < seedsFor(n); t++) {
      const seeds = deepFreeze(shuffleIds(n, random));
      const states = startBracket(bracket, seeds);
      checkPosition(bracket, states, new Set());
      const w1 = states.filter((s) => s.key.bracket === "W" && s.key.round === 1);
      expect(w1.filter((s) => s.status === "bye")).toHaveLength(bracket.size - n);
      // No bye v bye in round 1 (side a always has a player), and every player is in it once.
      expect(w1.every((s) => s.a?.kind === "player")).toBe(true);
      const inRound1 = w1.flatMap((s) => [sidePlayer(s, "a"), sidePlayer(s, "b")]).filter((x) => x !== null);
      expect(inRound1.sort()).toEqual([...seeds].sort());
      // Each seed goes where the shape says.
      const misplaced = bracket.matches.flatMap((m, i) =>
        (["a", "b"] as const).filter((side) => {
          const src = m[side];
          if (src.kind !== "seed") return false;
          const want = src.seed > n ? { kind: "bye" } : { kind: "player", playerId: seeds[src.seed - 1] };
          return !same(states[i][side], want);
        }),
      );
      expect(misplaced).toEqual([]);
      expect(states.some((s) => s.status === "ready")).toBe(true);
    }
  });

  it.each(fieldSizes(format))("n = %i: played to the end", (n) => {
    for (let seed = 0; seed < seedsFor(n); seed++) {
      const run = runComp({ players: n, format, gfReset }, n * 1000 + seed, { tableChance: 0.3, onStep: stepChecker() });
      checkFinished(run, false);
      expect(immediateRematches(run.bracket, run.states)).toEqual([]);
      // Deterministic: the same draw and the same steps give the same position.
      if (seed === 0) expect(replay(run.bracket, run.seeds, run.steps)).toEqual(run.states);
    }
  });

  it.each(fieldSizes(format))("n = %i: with withdrawals", (n) => {
    for (let seed = 0; seed < seedsFor(n); seed++) {
      const run = runComp({ players: n, format, gfReset }, n * 7919 + seed, {
        tableChance: 0.3,
        withdrawChance: 0.1,
        onStep: stepChecker(),
      });
      checkFinished(run, true);
      // Nobody played a withdrawn player: every result recorded after a withdrawal was between two
      // players who were still in at the time.
      for (const step of run.steps) {
        if (step.kind !== "result") continue;
        const s = stateOf(run.states, step.code);
        for (const id of [sidePlayer(s, "a"), sidePlayer(s, "b")]) {
          ok(id === null || !step.withdrawn.includes(id), `${step.code}: ${id} played after withdrawing`);
        }
      }
      if (seed === 0) expect(replay(run.bracket, run.seeds, run.steps)).toEqual(run.states);
    }
  });
});
