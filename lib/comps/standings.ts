import { alignStates, shapeIndex } from "./lookup";
import { playerOn } from "./settle";
import { codeOf, losersRoundWidth, roundsFor } from "./shape";
import type { Bracket, MatchState, Placing } from "./types";

/** The player who won a decided match, or null (undecided, or a bye went through). */
function winnerOf(state: MatchState | undefined): string | null {
  if (!state || state.status !== "done" || state.winner === null) return null;
  return playerOn(state, state.winner);
}

function loserOf(state: MatchState | undefined): string | null {
  if (!state || state.status !== "done" || state.winner === null) return null;
  return playerOn(state, state.winner === "a" ? "b" : "a");
}

/**
 * The match that decides the comp, once it has been decided: the final in single elimination; in
 * double, the first grand final unless the losers' bracket winner took it and there is a reset.
 */
function decider(bracket: Bracket, aligned: readonly (MatchState | undefined)[]): MatchState | null {
  const { at, firstFinal, reset } = shapeIndex(bracket);
  const done = (i: number | undefined): MatchState | null => {
    const st = i === undefined || i < 0 ? undefined : aligned[i];
    return st && st.status === "done" ? st : null;
  };
  if (bracket.format === "single") {
    return done(at.get(codeOf({ bracket: "W", round: roundsFor(bracket.size), slot: 1 })));
  }
  const first = done(firstFinal);
  if (!first) return null;
  if (first.winner === "a" || !bracket.gfReset) return first;
  return done(reset);
}

export function championOf(bracket: Bracket, states: readonly MatchState[]): string | null {
  return winnerOf(decider(bracket, alignStates(bracket, states)) ?? undefined);
}

/**
 * Where a player knocked out of `state` finishes. Single elimination: everyone out in round r
 * shares the place below the S/2^r who got further. Double: out in losers' round j is 3rd plus
 * everyone who went out in a later losers' round (the grand final's loser is placed separately).
 * Null when losing here doesn't knock a player out: a winners' match in double elimination, or a
 * grand final.
 */
function placeForLoser(bracket: Bracket, state: MatchState): number | null {
  const { bracket: side, round } = state.key;
  if (bracket.format === "single") return bracket.size / 2 ** round + 1;
  if (side !== "L") return null;
  const k = roundsFor(bracket.size);
  let place = 3;
  for (let later = round + 1; later <= 2 * (k - 1); later++) place += losersRoundWidth(bracket.size, later);
  return place;
}

export function placingsOf(bracket: Bracket, states: readonly MatchState[]): Placing[] {
  const aligned = alignStates(bracket, states);
  const byPlace = new Map<number, string[]>();
  const placed = new Set<string>();
  const add = (place: number, id: string | null): void => {
    if (id === null || placed.has(id)) return;
    placed.add(id);
    byPlace.set(place, [...(byPlace.get(place) ?? []), id]);
  };

  const final = decider(bracket, aligned);
  if (final) {
    add(1, winnerOf(final));
    add(2, loserOf(final));
  }
  for (const st of aligned) {
    if (!st) continue;
    const place = placeForLoser(bracket, st);
    if (place !== null) add(place, loserOf(st));
  }

  return [...byPlace.entries()].sort(([p], [q]) => p - q).map(([place, playerIds]) => ({ place, playerIds }));
}
