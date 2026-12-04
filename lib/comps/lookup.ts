import { codeOf } from "./shape";
import { BracketError } from "./types";
import type { Bracket, MatchKey, MatchState, SlotSource } from "./types";

/**
 * Finding matches and states by position in `bracket.matches` instead of by code. The engine looks
 * states up many times per call, and building a "W1-3" string for every lookup was most of its
 * running time.
 */

export interface ShapeIndex {
  /** `codes[i]` is the code of `bracket.matches[i]`. */
  codes: readonly string[];
  /** Code → position. */
  at: ReadonlyMap<string, number>;
  /** For each match, where sides a and b come from: the feeding match's position, or −1 for a seed. */
  from: readonly (readonly [number, number])[];
  /** For each match, the positions of the matches it sends its winner or loser to. */
  feeds: readonly (readonly number[])[];
  /** Positions of the first grand final and the reset, or −1 when the bracket has none. */
  firstFinal: number;
  reset: number;
}

const indexes = new WeakMap<Bracket, ShapeIndex>();

/**
 * The index for a bracket, worked out once per bracket object and kept against it. A bracket is
 * never edited after it is built (the server rebuilds it from the comp's row each time), so the
 * index can't go stale.
 */
export function shapeIndex(bracket: Bracket): ShapeIndex {
  const known = indexes.get(bracket);
  if (known) return known;
  const codes = bracket.matches.map((m) => codeOf(m.key));
  const at = new Map(codes.map((c, i) => [c, i]));
  const position = (src: SlotSource): number => (src.kind === "seed" ? -1 : (at.get(codeOf(src.of)) ?? -1));
  const from = bracket.matches.map((m) => [position(m.a), position(m.b)] as const);
  const feeds: number[][] = codes.map(() => []);
  from.forEach((sides, i) => {
    for (const f of sides) if (f >= 0 && !feeds[f].includes(i)) feeds[f].push(i);
  });
  const index: ShapeIndex = {
    codes,
    at,
    from,
    feeds,
    firstFinal: at.get(codeOf({ bracket: "GF", round: 1, slot: 1 })) ?? -1,
    reset: at.get(codeOf({ bracket: "GF", round: 2, slot: 1 })) ?? -1,
  };
  indexes.set(bracket, index);
  return index;
}

/** The position of `key` in the bracket, or a BracketError("unknown_match"). */
export function positionOf(bracket: Bracket, key: MatchKey): number {
  const code = codeOf(key);
  const i = shapeIndex(bracket).at.get(code);
  if (i === undefined) throw new BracketError("unknown_match", `There is no match ${code} in this bracket.`);
  return i;
}

const sameKey = (x: MatchKey, y: MatchKey): boolean =>
  x.bracket === y.bracket && x.round === y.round && x.slot === y.slot;

/**
 * `states` lined up with `bracket.matches`: entry i is the state of match i, or undefined when
 * there isn't one. States straight from the engine are already in order; anything else (rows
 * loaded in another order) is matched up by code.
 */
export function alignStates(bracket: Bracket, states: readonly MatchState[]): readonly (MatchState | undefined)[] {
  const matches = bracket.matches;
  if (states.length === matches.length && states.every((s, i) => sameKey(s.key, matches[i].key))) return states;
  const { at } = shapeIndex(bracket);
  const out: (MatchState | undefined)[] = matches.map(() => undefined);
  for (const s of states) {
    const i = at.get(codeOf(s.key));
    if (i !== undefined) out[i] = s;
  }
  return out;
}
