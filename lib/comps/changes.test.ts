import { describe, expect, it } from "vitest";
import { BracketError, canChangeResult, changeResult, isComplete, matchCode, placings, recordResult } from "./index";
import type { Bracket, MatchResult, MatchState } from "./index";
import {
  checkPosition,
  deepFreeze,
  fieldSizes,
  isLive,
  isPlayedState as isPlayed,
  lockedSet,
  ok,
  pick,
  playerIds,
  replay,
  runComp,
  seeded,
  seedsFor,
  VARIANTS,
} from "./bracket-fixture";

/**
 * changeResult against a replay: flipping a result that canChangeResult allows must give exactly
 * the position the comp would be in had the new result been recorded in the first place.
 */
describe.each(VARIANTS)("$label: changing a result", ({ format, gfReset }) => {
  /**
   * The matches whose result can't change: those feeding a match that is on a table or played,
   * directly or through byes and walkovers. Worked out independently of the engine, walking
   * backwards from each started match instead of forwards from the changed one.
   */
  function lockedByLaterPlay(bracket: Bracket, states: readonly MatchState[]): Set<string> {
    const matchBy = new Map(bracket.matches.map((m) => [matchCode(m.key), m]));
    const stateBy = new Map(states.map((st) => [matchCode(st.key), st]));
    const locked = new Set<string>();
    const walk = (code: string): void => {
      const m = matchBy.get(code);
      if (!m) return;
      for (const src of [m.a, m.b]) {
        if (src.kind === "seed") continue;
        const from = matchCode(src.of);
        locked.add(from);
        const st = stateBy.get(from);
        if (st && (st.status === "bye" || (st.status === "done" && st.walkover))) walk(from);
      }
    };
    for (const st of states) if (st.status === "on_table" || isPlayed(st)) walk(matchCode(st.key));
    return locked;
  }

  it.each(fieldSizes(format))("n = %i", (n) => {
    for (let seed = 0; seed < seedsFor(n); seed++) {
      const random = seeded(n * 31 + seed);
      // Snapshots at a few random points along a run (about three per comp).
      const snapshots: { at: number; states: readonly MatchState[]; withdrawn: string[] }[] = [];
      let at = 0;
      const run = runComp({ players: n, format, gfReset }, n * 104729 + seed, {
        tableChance: 0.3,
        withdrawChance: 0.03,
        onStep: (_bracket, states, _step, withdrawn) => {
          at++;
          if (random() < 3 / (2 * n)) snapshots.push({ at, states, withdrawn: [...withdrawn] });
        },
      });
      const { bracket, seeds, steps } = run;

      for (const snap of snapshots) {
        const { states } = snap;
        const withdrawn = lockedSet(snap.withdrawn);
        const prefix = steps.slice(0, snap.at);

        // canChangeResult agrees with an independent walk, and changeResult refuses when it's false.
        const changeable: MatchState[] = [];
        const locked = lockedByLaterPlay(bracket, states);
        for (const s of states.filter(isPlayed)) {
          const code = matchCode(s.key);
          const blocked = locked.has(code);
          ok(canChangeResult(bracket, states, s.key) === !blocked, `${code}: canChangeResult should be ${!blocked}`);
          if (!blocked) {
            changeable.push(s);
            continue;
          }
          let err: unknown = null;
          try {
            changeResult(bracket, states, s.key, { winner: "a", aFrames: null, bFrames: null }, withdrawn);
          } catch (e) {
            err = e;
          }
          ok(err instanceof BracketError && err.code === "later_played", `${code}: should refuse with later_played`);
        }
        if (changeable.length === 0) continue;

        // Two flips, each against a replay with the new result recorded in the first place.
        for (const s of [pick(changeable, random), pick(changeable, random)]) {
          const code = matchCode(s.key);
          const flipped: MatchResult = { winner: s.winner === "a" ? "b" : "a", aFrames: s.bFrames, bFrames: s.aFrames };
          const changed = deepFreeze(changeResult(bracket, states, s.key, flipped, withdrawn));
          const i = prefix.findIndex((st) => st.kind === "result" && st.code === code);
          const original = prefix[i];
          if (original.kind !== "result") throw new Error("unreachable");
          expect(changed).toEqual(replay(bracket, seeds, prefix, new Map([[i, { ...original, result: flipped }]])));
          checkPosition(bracket, changed, withdrawn);
        }
      }

      // From the last snapshot: a flip, then play on to the end. The comp still finishes properly.
      const last = snapshots.at(-1);
      if (!last) continue;
      const withdrawn = lockedSet(last.withdrawn);
      const changeable = last.states.filter((s) => isPlayed(s) && canChangeResult(bracket, last.states, s.key));
      if (changeable.length === 0) continue;
      const target = pick(changeable, random);
      let s: MatchState[] = changeResult(bracket, last.states, target.key, {
        winner: target.winner === "a" ? "b" : "a",
        aFrames: null,
        bFrames: null,
      });
      for (let guard = 0; guard < 400; guard++) {
        const live = s.filter(isLive);
        if (live.length === 0) break;
        const result: MatchResult = { winner: random() < 0.5 ? "a" : "b", aFrames: null, bFrames: null };
        s = deepFreeze(recordResult(bracket, s, pick(live, random).key, result, withdrawn));
        checkPosition(bracket, s, withdrawn);
      }
      expect(isComplete(bracket, s)).toBe(true);
      expect(placings(bracket, s).flatMap((p) => p.playerIds).sort()).toEqual(playerIds(n).sort());
    }
  });
});
