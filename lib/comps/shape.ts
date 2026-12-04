import { BracketError } from "./types";
import type { Bracket, BracketMatch, BracketSide, CompFormat, MatchKey, SlotSource } from "./types";

/**
 * The bracket's shape: which match feeds which. Rebuilt from (players, format, gfReset) every time,
 * never stored, so it is plain deterministic arithmetic with no state.
 */

/** "W1-3". The one place a key becomes a string, so map keys and on-screen labels always agree. */
export function codeOf(key: MatchKey): string {
  return `${key.bracket}${key.round}-${key.slot}`;
}

export function limitsOf(format: CompFormat): { min: number; max: number } {
  return { min: format === "double" ? 4 : 3, max: 64 };
}

/** k for a bracket of `size` (a power of two): the number of winners' rounds. */
export function roundsFor(size: number): number {
  let k = 0;
  while (2 ** k < size) k++;
  return k;
}

/** Matches in losers' round j. Rounds come in pairs of the same width: L1 and L2 have S/4, L3 and L4 S/8… */
export function losersRoundWidth(size: number, round: number): number {
  return size / 2 ** (Math.ceil(round / 2) + 1);
}

/**
 * Standard seed positions, top to bottom: for 8 it is 1 8 4 5 2 7 3 6, so round 1 is 1v8, 4v5,
 * 2v7, 3v6. Built by doubling: every seed s in the order for half the size is followed by its
 * mirror (2m + 1 − s), which keeps 1 and 2 in opposite halves, 1–4 in different quarters, and so
 * on. Seeds above n are byes, and because each one sits next to a top seed, a bye never meets a
 * bye in round 1 while n > S/2.
 */
export function seedOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const width = order.length * 2;
    order = order.flatMap((s) => [s, width + 1 - s]);
  }
  return order;
}

/**
 * Which winners' match a losers' drop-in slot takes its player from. Losers of W2, W4, W6 go in
 * reversed; W3 and W5 go in as they are. Reversing W2 sends each loser to the far side of the
 * losers' bracket from the players they knocked down there in W1, and alternating from then on
 * keeps it that way, so a dropping player never meets the opponent they beat in the round before.
 * The losers' final is the exception that can't be avoided: it has one slot and the whole field
 * feeds it.
 */
function dropInSlot(winnersRound: number, slot: number, width: number): number {
  return winnersRound % 2 === 0 ? width + 1 - slot : slot;
}

function isPlayerCount(players: number, format: CompFormat): boolean {
  const { min, max } = limitsOf(format);
  return Number.isInteger(players) && players >= min && players <= max;
}

export function buildShape(players: number, format: CompFormat, gfReset: boolean): Bracket {
  if (format !== "single" && format !== "double") {
    throw new BracketError("bad_players", `Unknown format: ${String(format)}`);
  }
  if (!isPlayerCount(players, format)) {
    const { min, max } = limitsOf(format);
    const label = format === "double" ? "Double elimination" : "Single elimination";
    throw new BracketError("bad_players", `${label} needs ${min} to ${max} players, not ${String(players)}.`);
  }

  let size = 2;
  while (size < players) size *= 2;
  const k = roundsFor(size);
  const double = format === "double";
  const key = (bracket: BracketSide, round: number, slot: number): MatchKey => ({ bracket, round, slot });
  const winnerOf = (of: MatchKey): SlotSource => ({ kind: "winner", of });
  const loserOf = (of: MatchKey): SlotSource => ({ kind: "loser", of });
  const matches: BracketMatch[] = [];

  // Winners' bracket. Every W round comes before every L round, and W1 before W2 and so on, so
  // the list is in feeding order without sorting.
  const order = seedOrder(size);
  for (let s = 1; s <= size / 2; s++) {
    matches.push({
      key: key("W", 1, s),
      a: { kind: "seed", seed: order[2 * s - 2] },
      b: { kind: "seed", seed: order[2 * s - 1] },
      final: !double && k === 1,
    });
  }
  for (let r = 2; r <= k; r++) {
    for (let s = 1; s <= size / 2 ** r; s++) {
      matches.push({
        key: key("W", r, s),
        a: winnerOf(key("W", r - 1, 2 * s - 1)),
        b: winnerOf(key("W", r - 1, 2 * s)),
        final: !double && r === k,
      });
    }
  }
  if (!double) return { format, players, size, gfReset: false, matches };

  // Losers' bracket: L1 pairs the W1 losers with each other. Then for each later winners' round r,
  // a drop-in round (the survivors of the losers' bracket on side a, the losers of Wr on side b),
  // and, except after the winners' final, a round where the losers' bracket plays itself down.
  for (let s = 1; s <= size / 4; s++) {
    matches.push({
      key: key("L", 1, s),
      a: loserOf(key("W", 1, 2 * s - 1)),
      b: loserOf(key("W", 1, 2 * s)),
      final: false,
    });
  }
  for (let r = 2; r <= k; r++) {
    const dropRound = 2 * (r - 1);
    const width = size / 2 ** r;
    for (let t = 1; t <= width; t++) {
      matches.push({
        key: key("L", dropRound, t),
        a: winnerOf(key("L", dropRound - 1, t)),
        b: loserOf(key("W", r, dropInSlot(r, t, width))),
        final: false,
      });
    }
    if (r === k) break;
    for (let t = 1; t <= width / 2; t++) {
      matches.push({
        key: key("L", dropRound + 1, t),
        a: winnerOf(key("L", dropRound, 2 * t - 1)),
        b: winnerOf(key("L", dropRound, 2 * t)),
        final: false,
      });
    }
  }

  // Grand final: the winners' bracket winner on side a. The reset keeps the same two players on
  // the same sides (a = the first final's loser, which is the side-a player whenever the reset is
  // played), so the screens show it as the same match again.
  const first = key("GF", 1, 1);
  matches.push({ key: first, a: winnerOf(key("W", k, 1)), b: winnerOf(key("L", 2 * (k - 1), 1)), final: true });
  if (gfReset) {
    matches.push({ key: key("GF", 2, 1), a: loserOf(first), b: winnerOf(first), final: true });
  }
  return { format, players, size, gfReset, matches };
}

const SINGLE_NAMES = ["Final", "Semi-final", "Quarter-final"];
const WINNERS_NAMES = ["Winners' final", "Winners' semi-final", "Winners' quarter-final"];

export function nameOfRound(bracket: Bracket, key: MatchKey): string {
  const k = roundsFor(bracket.size);
  if (key.bracket === "GF") return key.round === 1 ? "Grand final" : "Grand final (reset)";
  if (key.bracket === "L") return key.round === 2 * (k - 1) ? "Losers' final" : `Losers' round ${key.round}`;
  const fromEnd = k - key.round;
  if (bracket.format === "single") return SINGLE_NAMES[fromEnd] ?? `Round ${key.round}`;
  return WINNERS_NAMES[fromEnd] ?? `Winners' round ${key.round}`;
}
