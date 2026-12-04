/**
 * The bracket engine. SIGNATURES ARE THE CONTRACT (the server and the screens are written against
 * them). See docs/BATCH4-SPEC.md, "The bracket engine".
 *
 * The position is never patched in place: every function that changes it reads back the facts
 * (seeds, decided results, matches on a table, withdrawals), edits one, and settles the whole
 * bracket again (settle.ts). The shape is in shape.ts, places and the champion in standings.ts,
 * and lookup.ts finds matches and states by position.
 */
import { alignStates, positionOf, shapeIndex } from "./lookup";
import { isPlayed, readFacts, settle } from "./settle";
import type { Facts, ReadFacts } from "./settle";
import { buildShape, codeOf, limitsOf, nameOfRound } from "./shape";
import { championOf, placingsOf } from "./standings";
import { BracketError } from "./types";
import type { Bracket, CompFormat, MatchKey, MatchResult, MatchState, Placing } from "./types";

export * from "./types";

/** "W1-3": bracket, round, slot. Stable; use it as a map key and in "Winner of W1-3". */
export function matchCode(key: MatchKey): string {
  return codeOf(key);
}

/** The smallest and largest field a format takes. Single: 3–64. Double: 4–64. */
export function playerLimits(format: CompFormat): { min: number; max: number } {
  return limitsOf(format);
}

/**
 * The bracket's shape for `players` entrants. Deterministic. Throws BracketError("bad_players")
 * outside `playerLimits`. `gfReset` is ignored (false) for single elimination.
 *
 * Order: the winners' rounds, then the losers' rounds, then the grand final and its reset, each
 * round top slot first, which puts every match after the matches that feed it.
 */
export function buildBracket(input: { players: number; format: CompFormat; gfReset: boolean }): Bracket {
  return buildShape(input.players, input.format, input.gfReset);
}

/** A shuffled copy (Fisher–Yates). `random` returns [0, 1), like Math.random. */
export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    // Clamped so a source that returns exactly 1 (or garbage) still picks a real index.
    const r = random();
    const j = Number.isFinite(r) ? Math.min(i, Math.max(0, Math.floor(r * (i + 1)))) : 0;
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * The opening position: `seededPlayerIds[i]` is seed i + 1 and its length must equal
 * `bracket.players`. Round 1 is filled in and every bye is settled as far as it reaches.
 * Returns one state per bracket match, in `bracket.matches` order. Throws
 * BracketError("bad_players") for the wrong number of players, a blank id or the same id twice.
 */
export function startBracket(bracket: Bracket, seededPlayerIds: readonly string[]): MatchState[] {
  if (seededPlayerIds.length !== bracket.players) {
    throw new BracketError(
      "bad_players",
      `The bracket is for ${bracket.players} players but ${seededPlayerIds.length} were drawn.`,
    );
  }
  if (new Set(seededPlayerIds).size !== seededPlayerIds.length || seededPlayerIds.some((id) => id === "")) {
    throw new BracketError("bad_players", "Every player in the draw needs their own id.");
  }
  const seeds = new Map(seededPlayerIds.map((id, i) => [i + 1, id]));
  return settle(bracket, { seeds, played: new Map(), walkovers: new Map(), onTable: new Set(), withdrawn: new Set() });
}

/**
 * Who counts as withdrawn. The set passed in is meant to be everyone; anyone who has already
 * conceded a walkover in `states` is added to it, because a walkover can't be undone without
 * possibly throwing away results played after it.
 */
function withdrawnFrom(facts: ReadFacts, withdrawn: ReadonlySet<string> | undefined): Set<string> {
  return new Set([...(withdrawn ?? []), ...facts.conceded]);
}

/**
 * Records the result of a match that is `ready` or `on_table`, and carries it forward: the winner
 * and loser move on, byes they meet are settled, the reset final is opened or marked not needed.
 * `withdrawn` (player ids): any match they are now in, or reach, is a walkover for the opponent.
 * Pass every withdrawn player; left out, only players who have already conceded a walkover in
 * `states` are known to be withdrawn.
 * Returns a new array; the input is not changed. Throws BracketError("not_playable" | "unknown_match").
 */
export function recordResult(
  bracket: Bracket,
  states: readonly MatchState[],
  key: MatchKey,
  result: MatchResult,
  withdrawn?: ReadonlySet<string>,
): MatchState[] {
  const i = positionOf(bracket, key);
  const state = alignStates(bracket, states)[i];
  if (!state || (state.status !== "ready" && state.status !== "on_table")) {
    throw new BracketError("not_playable", `${codeOf(key)} isn't ready to play.`);
  }
  return withResult(bracket, states, i, state, result, withdrawn);
}

function withResult(
  bracket: Bracket,
  states: readonly MatchState[],
  position: number,
  state: MatchState,
  result: MatchResult,
  withdrawn: ReadonlySet<string> | undefined,
): MatchState[] {
  const a = state.a;
  const b = state.b;
  if (a?.kind !== "player" || b?.kind !== "player") {
    throw new BracketError("not_playable", `${codeOf(state.key)} doesn't have two players.`);
  }
  const facts = readFacts(bracket, states);
  const played = new Map(facts.played);
  played.set(position, {
    a: a.playerId,
    b: b.playerId,
    result: { winner: result.winner, aFrames: result.aFrames, bFrames: result.bFrames },
  });
  const onTable = new Set(facts.onTable);
  onTable.delete(position);
  const next: Facts = { ...facts, played, onTable, withdrawn: withdrawnFrom(facts, withdrawn) };
  return settle(bracket, next);
}

/**
 * Whether a played match's result can still be changed: true while no match it feeds (following
 * through byes and walkovers) is on a table or was played. False for a match that isn't `done` by
 * play (a walkover or a bye has no result to change). Throws BracketError("unknown_match").
 */
export function canChangeResult(bracket: Bracket, states: readonly MatchState[], key: MatchKey): boolean {
  const start = positionOf(bracket, key);
  const aligned = alignStates(bracket, states);
  if (!isPlayed(aligned[start])) return false;

  // Both the winner's and the loser's path. A bye or walkover further on was settled from this
  // result without anyone playing, so it gets re-settled too and the search goes through it.
  const { feeds } = shapeIndex(bracket);
  const queue = [...feeds[start]];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const i = queue.shift() as number;
    const next = aligned[i];
    if (!next) continue;
    if (next.status === "on_table" || isPlayed(next)) return false;
    if (next.status !== "bye" && !(next.status === "done" && next.walkover)) continue;
    for (const fed of feeds[i]) {
      if (seen.has(fed)) continue;
      seen.add(fed);
      queue.push(fed);
    }
  }
  return true;
}

/**
 * Replaces a played match's result and re-settles everything it fed. Throws
 * BracketError("later_played") when `canChangeResult` is false, "not_playable" when the match has
 * no played result. `withdrawn` as for `recordResult`.
 */
export function changeResult(
  bracket: Bracket,
  states: readonly MatchState[],
  key: MatchKey,
  result: MatchResult,
  withdrawn?: ReadonlySet<string>,
): MatchState[] {
  const i = positionOf(bracket, key);
  const state = alignStates(bracket, states)[i];
  if (!state || !isPlayed(state)) {
    throw new BracketError("not_playable", `${codeOf(key)} has no played result to change.`);
  }
  if (!canChangeResult(bracket, states, key)) {
    throw new BracketError("later_played", "Matches after this one have been played. Change those first.");
  }
  return withResult(bracket, states, i, state, result, withdrawn);
}

/**
 * Re-settles the bracket for the players who have withdrawn (pass ALL of them, not only the
 * newest): every match a withdrawn player is in that hasn't been played, and every one they
 * reach afterwards, becomes a walkover for the opponent. A match that was on a table comes back
 * `done`. Results already played stand. A player who has already conceded a walkover stays
 * withdrawn even if left out of the set: a withdrawal can't be undone here.
 */
export function applyWithdrawals(bracket: Bracket, states: readonly MatchState[], withdrawn: ReadonlySet<string>): MatchState[] {
  const facts = readFacts(bracket, states);
  return settle(bracket, { ...facts, withdrawn: withdrawnFrom(facts, withdrawn) });
}

/** True once the bracket has a champion. */
export function isComplete(bracket: Bracket, states: readonly MatchState[]): boolean {
  return championOf(bracket, states) !== null;
}

/** The winner's player id, or null while the comp is still going. */
export function champion(bracket: Bracket, states: readonly MatchState[]): string | null {
  return championOf(bracket, states);
}

/**
 * The places decided so far, best first. Empty until someone is out. A place is decided when the
 * player can finish nowhere else (knocked out, or the comp is over).
 *
 * Single elimination: 1st, 2nd, then the semi-final losers share 3rd, the quarter-final losers
 * 5th, and so on. Double: 1st, 2nd (lost the grand final), 3rd (lost the losers' final), 4th, then
 * everyone out in the same losers' round shares a place (two 5ths, two 7ths, four 9ths…). Byes
 * are never players, so a round with byes has fewer people sharing its place. A withdrawn player
 * gets the place of the round they conceded in.
 */
export function placings(bracket: Bracket, states: readonly MatchState[]): Placing[] {
  return placingsOf(bracket, states);
}

/**
 * What to call a match's round. Single elimination: "Final", "Semi-final", "Quarter-final",
 * otherwise "Round N". Double elimination, winners' side: "Winners' final", "Winners' semi-final",
 * "Winners' quarter-final", otherwise "Winners' round N"; losers' side: "Losers' final" for the
 * last losers' round, otherwise "Losers' round N"; then "Grand final" and "Grand final (reset)".
 * Throws BracketError("unknown_match") for a match the bracket doesn't have.
 */
export function roundName(bracket: Bracket, key: MatchKey): string {
  positionOf(bracket, key);
  return nameOfRound(bracket, key);
}
