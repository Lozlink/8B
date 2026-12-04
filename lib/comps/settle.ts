import { alignStates, shapeIndex } from "./lookup";
import type { Bracket, BracketMatch, MatchResult, MatchState, Occupant, Side, SlotSource } from "./types";

/**
 * The position is worked out from scratch every time, from the few facts that can't be derived:
 * who drew which seed, which matches were decided and how, which are on a table, and who has
 * withdrawn. Everything else (who is in each later match, byes, new walkovers, the reset final)
 * follows from those, so recording, changing and withdrawing are all "edit the facts, settle again"
 * and can't drift out of step with each other.
 *
 * Facts are keyed by the match's position in `bracket.matches` (see lookup.ts).
 */

/** A decided result, with the two players it was between. */
export interface Decided {
  a: string;
  b: string;
  result: MatchResult;
}

export interface Facts {
  /** Seed (1-based) → player id. */
  seeds: ReadonlyMap<number, string>;
  /** Position → its played result. */
  played: ReadonlyMap<number, Decided>;
  /**
   * Position → a walkover already given. It stands like a played result: if the player who won
   * it withdraws later, the match isn't re-decided as "both withdrawn", which would hand it to
   * whoever is on side a and undo everything the real winner has played since.
   */
  walkovers: ReadonlyMap<number, Decided>;
  /** Positions of matches the server has put on a table. */
  onTable: ReadonlySet<number>;
  withdrawn: ReadonlySet<string>;
}

/** What can be read back from a stored position. */
export interface ReadFacts extends Omit<Facts, "withdrawn"> {
  /** Players who lost a walkover. Only a withdrawn player ever does, so these are withdrawn. */
  conceded: ReadonlySet<string>;
}

const other = (side: Side): Side => (side === "a" ? "b" : "a");

const copyOccupant = (o: Occupant): Occupant =>
  o === null ? null : o.kind === "bye" ? { kind: "bye" } : { kind: "player", playerId: o.playerId };

/** The player on `side`, or null for a bye or an unknown side. */
export function playerOn(state: MatchState, side: Side): string | null {
  const o = state[side];
  return o !== null && o.kind === "player" ? o.playerId : null;
}

/** Done by play: has a winner, both sides are players, and it wasn't a walkover. */
export function isPlayed(state: MatchState | undefined): boolean {
  return (
    state !== undefined &&
    state.status === "done" &&
    !state.walkover &&
    state.winner !== null &&
    playerOn(state, "a") !== null &&
    playerOn(state, "b") !== null
  );
}

export function readFacts(bracket: Bracket, states: readonly MatchState[]): ReadFacts {
  const aligned = alignStates(bracket, states);
  const seeds = new Map<number, string>();
  const played = new Map<number, Decided>();
  const walkovers = new Map<number, Decided>();
  const onTable = new Set<number>();
  const conceded = new Set<string>();

  bracket.matches.forEach((m, i) => {
    const st = aligned[i];
    if (!st) return;
    for (const side of ["a", "b"] as const) {
      const src = m[side];
      const id = playerOn(st, side);
      if (src.kind === "seed" && id !== null) seeds.set(src.seed, id);
    }
    const a = playerOn(st, "a");
    const b = playerOn(st, "b");
    if (a === null || b === null) return;
    if (st.status === "on_table") onTable.add(i);
    if (st.status !== "done" || st.winner === null) return;
    if (st.walkover) {
      conceded.add(st.winner === "a" ? b : a);
      walkovers.set(i, { a, b, result: { winner: st.winner, aFrames: null, bFrames: null } });
    } else {
      played.set(i, { a, b, result: { winner: st.winner, aFrames: st.aFrames, bFrames: st.bFrames } });
    }
  });
  return { seeds, played, walkovers, onTable, conceded };
}

function occupantFrom(
  src: SlotSource,
  fromPosition: number,
  bracket: Bracket,
  settled: readonly MatchState[],
  facts: Facts,
): Occupant {
  if (src.kind === "seed") {
    if (src.seed > bracket.players) return { kind: "bye" };
    const id = facts.seeds.get(src.seed);
    return id === undefined ? null : { kind: "player", playerId: id };
  }
  const from = fromPosition >= 0 ? settled[fromPosition] : undefined;
  if (!from || (from.status !== "done" && from.status !== "bye")) return null;
  // Bye v bye: a bye goes on, whichever way the match is followed.
  if (from.winner === null) return { kind: "bye" };
  return copyOccupant(from[src.kind === "winner" ? from.winner : other(from.winner)]);
}

function settleMatch(match: BracketMatch, position: number, a: Occupant, b: Occupant, facts: Facts): MatchState {
  const base = { key: { ...match.key }, a, b, aFrames: null, bFrames: null, walkover: false };
  if (a === null || b === null) return { ...base, status: "waiting", winner: null };
  if (a.kind === "bye" || b.kind === "bye") {
    // Player v bye: the player goes through, withdrawn or not (they concede the next one instead).
    const winner: Side | null = a.kind === "player" ? "a" : b.kind === "player" ? "b" : null;
    return { ...base, status: "bye", winner };
  }

  // A decided result only counts while the same two players are in the match. If an earlier change
  // put someone else here, the old result no longer describes this match.
  const same = (d: Decided | undefined): d is Decided => d !== undefined && d.a === a.playerId && d.b === b.playerId;
  const played = facts.played.get(position);
  if (same(played)) {
    const { winner, aFrames, bFrames } = played.result;
    return { ...base, status: "done", winner, aFrames, bFrames };
  }
  const given = facts.walkovers.get(position);
  if (same(given)) return { ...base, status: "done", winner: given.result.winner, walkover: true };

  const aOut = facts.withdrawn.has(a.playerId);
  const bOut = facts.withdrawn.has(b.playerId);
  if (aOut || bOut) {
    // Both withdrawn: side a goes through and concedes the next match in turn.
    return { ...base, status: "done", winner: aOut && !bOut ? "b" : "a", walkover: true };
  }
  return { ...base, status: facts.onTable.has(position) ? "on_table" : "ready", winner: null };
}

/** One fresh state per bracket match, in bracket order. */
export function settle(bracket: Bracket, facts: Facts): MatchState[] {
  const { from, firstFinal, reset } = shapeIndex(bracket);
  const out: MatchState[] = [];
  bracket.matches.forEach((m, i) => {
    const first = i === reset && firstFinal >= 0 ? out[firstFinal] : undefined;
    if (i === reset && (!first || first.status !== "done")) {
      out.push(settleMatch(m, i, null, null, facts));
    } else if (i === reset && first?.winner === "a") {
      // The winners' bracket winner took the first final, so they haven't lost: no reset.
      out.push({ ...settleMatch(m, i, null, null, facts), status: "not_needed" });
    } else {
      const a = occupantFrom(m.a, from[i][0], bracket, out, facts);
      const b = occupantFrom(m.b, from[i][1], bracket, out, facts);
      out.push(settleMatch(m, i, a, b, facts));
    }
  });
  return out;
}
