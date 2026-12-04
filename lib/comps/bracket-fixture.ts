/**
 * Test helpers for the bracket engine: a seeded random source, deep-freezing, and a driver that
 * plays a comp the way the server would (tables, results, withdrawals) while logging each step so
 * a run can be replayed with one result changed. Only the tests import this.
 */
import {
  applyWithdrawals,
  buildBracket,
  champion,
  isComplete,
  matchCode,
  placings,
  playerLimits,
  recordResult,
  shuffle,
  startBracket,
} from "./index";
import type { Bracket, CompFormat, MatchKey, MatchResult, MatchState, Side, SlotSource } from "./index";

/** mulberry32: small, fast, and the same sequence for the same seed on every machine. */
export function seeded(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = t;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)];
}

/** Freezes every object and array it can reach, so an engine that mutates an input throws. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** A Set that throws if anything tries to change it (Object.freeze doesn't stop Set.add). */
export function lockedSet<T>(items: Iterable<T>): ReadonlySet<T> {
  const s = new Set(items);
  const refuse = (): never => {
    throw new Error("the engine changed a set it was given");
  };
  s.add = refuse;
  s.delete = refuse;
  s.clear = refuse;
  return Object.freeze(s);
}

export const playerIds = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i + 1}`);

export const shuffleIds = (n: number, random: () => number): string[] => shuffle(playerIds(n), random);

const sourceText = (src: SlotSource): string =>
  src.kind === "seed" ? `s${src.seed}` : `${src.kind === "winner" ? "W" : "L"}(${matchCode(src.of)})`;

/** "W2-1: W(W1-1) v W(W1-2)", with " final" on matches played to the final race. */
export function describeShape(bracket: Bracket): string[] {
  return bracket.matches.map(
    (m) => `${matchCode(m.key)}: ${sourceText(m.a)} v ${sourceText(m.b)}${m.final ? " final" : ""}`,
  );
}

const occText = (o: MatchState["a"]): string => (o === null ? "?" : o.kind === "bye" ? "bye" : o.playerId);

/** "W1-1 p1 v bye: bye a". */
export function describeState(s: MatchState): string {
  const tail = s.winner ? ` ${s.winner}${s.walkover ? " wo" : ""}` : "";
  return `${matchCode(s.key)} ${occText(s.a)} v ${occText(s.b)}: ${s.status}${tail}`;
}

export function stateOf(states: readonly MatchState[], code: string): MatchState {
  const s = states.find((x) => matchCode(x.key) === code);
  if (!s) throw new Error(`no state ${code}`);
  return s;
}

export function key(code: string): MatchKey {
  const m = /^(W|L|GF)(\d+)-(\d+)$/.exec(code);
  if (!m) throw new Error(`bad code ${code}`);
  return { bracket: m[1] as MatchKey["bracket"], round: Number(m[2]), slot: Number(m[3]) };
}

export const sidePlayer = (s: MatchState, side: Side): string | null => {
  const o = s[side];
  return o !== null && o.kind === "player" ? o.playerId : null;
};

export const loserId = (s: MatchState): string | null =>
  s.status === "done" && s.winner ? sidePlayer(s, s.winner === "a" ? "b" : "a") : null;

export const winnerId = (s: MatchState): string | null =>
  (s.status === "done" || s.status === "bye") && s.winner ? sidePlayer(s, s.winner) : null;

/** What the server does to put a match on a table: flips ready to on_table, nothing else. */
export function putOnTable(states: readonly MatchState[], code: string): MatchState[] {
  return states.map((s) => {
    if (matchCode(s.key) !== code) return s;
    if (s.status !== "ready") throw new Error(`${code} isn't ready`);
    return { ...s, status: "on_table" };
  });
}

/** A random result for a race to 2 (sometimes only who won, like staff in a hurry). */
export function randomResult(random: () => number): MatchResult {
  const winner: Side = random() < 0.5 ? "a" : "b";
  if (random() < 0.2) return { winner, aFrames: null, bFrames: null };
  const lost = Math.floor(random() * 2);
  return winner === "a" ? { winner, aFrames: 2, bFrames: lost } : { winner, aFrames: lost, bFrames: 2 };
}

export type Step =
  /** `players`: who was put on the table, [a, b]. */
  | { kind: "table"; code: string; players: [string, string] }
  /** `withdrawn`: everyone withdrawn at the time, passed to recordResult as the server would. */
  | { kind: "result"; code: string; result: MatchResult; withdrawn: string[] }
  | { kind: "withdraw"; withdrawn: string[] };

/**
 * Applies one logged step. `lenient` (replaying with a result changed): a table step does nothing
 * unless the match is ready between the same two players, because in that version of the night
 * those two never sat down to it.
 */
export function applyStep(bracket: Bracket, states: readonly MatchState[], step: Step, lenient = false): MatchState[] {
  switch (step.kind) {
    case "table": {
      const s = stateOf(states, step.code);
      const same = sidePlayer(s, "a") === step.players[0] && sidePlayer(s, "b") === step.players[1];
      if (lenient && (s.status !== "ready" || !same)) return [...states];
      return putOnTable(states, step.code);
    }
    case "result":
      return recordResult(bracket, states, key(step.code), step.result, lockedSet(step.withdrawn));
    case "withdraw":
      return applyWithdrawals(bracket, states, lockedSet(step.withdrawn));
  }
}

export interface RunOptions {
  /** Chance per step of withdrawing a player who is still in. */
  withdrawChance?: number;
  /** Chance per step of putting a ready match on a table instead of finishing one. */
  tableChance?: number;
  /** Stop after this many steps (to look at a comp part way through). */
  maxSteps?: number;
  /** Called after every step with the new position. */
  onStep?: (bracket: Bracket, states: readonly MatchState[], step: Step, withdrawn: ReadonlySet<string>) => void;
}

export interface Run {
  bracket: Bracket;
  seeds: string[];
  states: MatchState[];
  steps: Step[];
  withdrawn: Set<string>;
}

/** Draws and plays a comp with random winners, the way the server and staff would. */
export function runComp(
  input: { players: number; format: CompFormat; gfReset: boolean },
  seed: number,
  opts: RunOptions = {},
): Run {
  const random = seeded(seed);
  const bracket = deepFreeze(buildBracket(input));
  const seeds = shuffleIds(input.players, random);
  let states: MatchState[] = deepFreeze(startBracket(bracket, deepFreeze([...seeds])));
  const steps: Step[] = [];
  const withdrawn = new Set<string>();
  const maxSteps = opts.maxSteps ?? Number.POSITIVE_INFINITY;

  for (let guard = 0; guard < 1000 && steps.length < maxSteps; guard++) {
    const ready = states.filter((s) => s.status === "ready");
    const live = states.filter((s) => s.status === "ready" || s.status === "on_table");
    if (live.length === 0) break;

    let step: Step;
    const stillIn = stillInPlayers(states, withdrawn);
    if (opts.withdrawChance && stillIn.length > 1 && random() < opts.withdrawChance) {
      withdrawn.add(pick(stillIn, random));
      step = { kind: "withdraw", withdrawn: [...withdrawn] };
    } else if (opts.tableChance && ready.length > 0 && random() < opts.tableChance) {
      const m = pick(ready, random);
      step = { kind: "table", code: matchCode(m.key), players: [sidePlayer(m, "a") ?? "", sidePlayer(m, "b") ?? ""] };
    } else {
      step = { kind: "result", code: matchCode(pick(live, random).key), result: randomResult(random), withdrawn: [...withdrawn] };
    }
    states = deepFreeze(applyStep(bracket, states, step));
    steps.push(step);
    opts.onStep?.(bracket, states, step, withdrawn);
  }
  return { bracket, seeds, states, steps, withdrawn };
}

/** Plays `steps` again from the same draw, with `replace` standing in for one step. */
export function replay(bracket: Bracket, seeds: readonly string[], steps: readonly Step[], replace?: Map<number, Step>): MatchState[] {
  let states: MatchState[] = startBracket(bracket, seeds);
  steps.forEach((step, i) => {
    states = applyStep(bracket, states, replace?.get(i) ?? step, replace !== undefined);
  });
  return states;
}

/** Players still in (in a match that hasn't been decided) who haven't withdrawn. */
function stillInPlayers(states: readonly MatchState[], withdrawn: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  for (const s of states) {
    if (s.status !== "waiting" && s.status !== "ready" && s.status !== "on_table") continue;
    for (const side of ["a", "b"] as const) {
      const id = sidePlayer(s, side);
      if (id !== null && !withdrawn.has(id)) seen.add(id);
    }
  }
  return [...seen].sort();
}

// ---------------------------------------------------------------------------
// Shared by the property tests. Plain asserts (`ok`) instead of vitest's `expect`: these run after
// every step of thousands of comps, and the matchers cost far more than the engine does.
// ---------------------------------------------------------------------------

export interface Variant {
  format: CompFormat;
  gfReset: boolean;
  label: string;
}

export const VARIANTS: Variant[] = [
  { format: "single", gfReset: false, label: "single" },
  { format: "double", gfReset: true, label: "double, reset on" },
  { format: "double", gfReset: false, label: "double, reset off" },
];

/** Every field size the format takes. */
export function fieldSizes(format: CompFormat): number[] {
  const { min, max } = playerLimits(format);
  return Array.from({ length: max - min + 1 }, (_, i) => min + i);
}

/**
 * Draws per field size. Small fields get the most: that's where byes, bye v bye in the losers'
 * bracket and the smallest losers' brackets are, and they're cheap. A big field's single run
 * already covers over a hundred matches.
 */
export const seedsFor = (n: number): number => (n <= 16 ? 12 : n <= 32 ? 6 : 3);

export function ok(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(what);
}

export const isLive = (s: MatchState): boolean => s.status === "ready" || s.status === "on_table";
export const isPlayedState = (s: MatchState): boolean => s.status === "done" && !s.walkover;

const sameKey = (x: MatchKey, y: MatchKey): boolean =>
  x.bracket === y.bracket && x.round === y.round && x.slot === y.slot;

/** Field by field (JSON.stringify on every state of every step is too slow here). */
export function sameState(x: MatchState, y: MatchState): boolean {
  return (
    sameKey(x.key, y.key) &&
    x.status === y.status &&
    x.winner === y.winner &&
    x.aFrames === y.aFrames &&
    x.bFrames === y.bFrames &&
    x.walkover === y.walkover &&
    occText(x.a) === occText(y.a) &&
    occText(x.b) === occText(y.b)
  );
}

const FIRST_FINAL: MatchKey = { bracket: "GF", round: 1, slot: 1 };
const RESET: MatchKey = { bracket: "GF", round: 2, slot: 1 };

/** Everything that must hold after every step, whatever happened before. */
export function checkPosition(bracket: Bracket, states: readonly MatchState[], withdrawn: ReadonlySet<string>): void {
  ok(states.length === bracket.matches.length, "one state per match");
  const busy = new Set<string>();
  let first: MatchState | null = null;
  let reset: MatchState | null = null;
  states.forEach((s, i) => {
    const code = (): string => matchCode(s.key);
    ok(sameKey(s.key, bracket.matches[i].key), `${code()}: states are in bracket order`);
    if (sameKey(s.key, FIRST_FINAL)) first = s;
    if (sameKey(s.key, RESET)) reset = s;
    const pa = sidePlayer(s, "a");
    const pb = sidePlayer(s, "b");
    const clean = s.aFrames === null && s.bFrames === null && !s.walkover;
    switch (s.status) {
      case "waiting":
        ok(s.a === null || s.b === null, `${code()}: waiting with both sides known`);
        ok(s.winner === null && clean, `${code()}: waiting with a result`);
        break;
      case "ready":
      case "on_table":
        ok(pa !== null && pb !== null && pa !== pb, `${code()}: ${s.status} needs two players`);
        ok(s.winner === null && clean, `${code()}: ${s.status} with a result`);
        // Nobody is in two matches at once, and nobody is asked to play a withdrawn player.
        for (const id of [pa, pb]) {
          ok(!busy.has(id), `${id} is in two matches at once`);
          ok(!withdrawn.has(id), `${code()}: ${id} has withdrawn but is due to play`);
          busy.add(id);
        }
        break;
      case "done": {
        ok(pa !== null && pb !== null && s.winner !== null, `${code()}: done needs two players and a winner`);
        if (!s.walkover) break;
        ok(s.aFrames === null && s.bFrames === null, `${code()}: a walkover has frames`);
        const l = s.winner === "a" ? pb : pa;
        ok(withdrawn.has(l), `${code()}: ${l} lost a walkover without withdrawing`);
        break;
      }
      case "bye":
        ok(s.a !== null && s.b !== null && (s.a.kind === "bye" || s.b.kind === "bye"), `${code()}: a bye needs a bye`);
        ok(s.winner === (pa !== null ? "a" : pb !== null ? "b" : null), `${code()}: the player goes through a bye`);
        ok(clean, `${code()}: a bye has a result`);
        break;
      case "not_needed":
        ok(sameKey(s.key, RESET) && s.winner === null, `${code()}: only the reset is ever not needed`);
        break;
    }
  });

  // The reset final follows the first final: same two players, same sides.
  if (bracket.format === "double" && bracket.gfReset) checkReset(first, reset);

  // isComplete flips exactly when the champion is known, and the champion is always 1st.
  const champ = champion(bracket, states);
  ok(isComplete(bracket, states) === (champ !== null), "isComplete agrees with champion");
  const places = placings(bracket, states);
  if (champ !== null) ok(places[0]?.place === 1 && places[0].playerIds.join() === champ, "the champion is 1st");
  else ok(places.every((p) => p.place > 2), "no 1st or 2nd before the end");
  const placed = places.flatMap((p) => p.playerIds);
  ok(new Set(placed).size === placed.length, "nobody placed twice");
  ok(places.every((p, i) => i === 0 || places[i - 1].place < p.place), "places best first");
}

function checkReset(first: MatchState | null, reset: MatchState | null): void {
  ok(first !== null && reset !== null, "both grand finals are there");
  if (first.status !== "done") ok(reset.status === "waiting", "reset before the first final");
  else if (first.winner === "a") ok(reset.status === "not_needed", "reset after side a won");
  else {
    ok(isLive(reset) || reset.status === "done", "reset is on after side b won");
    const samePlayers = sidePlayer(reset, "a") === sidePlayer(first, "a") && sidePlayer(reset, "b") === sidePlayer(first, "b");
    ok(samePlayers, "the reset has the same players on the same sides");
  }
}
