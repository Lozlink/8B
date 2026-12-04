/**
 * The bracket engine's contract (docs/BATCH4-SPEC.md, "The bracket engine"). Pure: no I/O, no
 * clock, no randomness except the `random` handed in. Importable from server and client alike.
 *
 * Two layers:
 *   Bracket      — the SHAPE: which match feeds which. A pure function of (players, format,
 *                  gfReset), so it is never stored: the server rebuilds it from the comp's row.
 *   MatchState[] — who is in each match and how it went. One entry per bracket match, stored as
 *                  one `comp_matches` row each.
 */

export type CompFormat = "single" | "double";

/**
 * W  — winners' bracket. In single elimination it is the whole bracket.
 * L  — losers' bracket (double elimination only).
 * GF — grand final (double elimination only): round 1 is the final, round 2 its reset.
 */
export type BracketSide = "W" | "L" | "GF";

/** Rounds and slots count from 1. Slot 1 is the top match of its round. */
export interface MatchKey {
  bracket: BracketSide;
  round: number;
  slot: number;
}

export type Side = "a" | "b";

/** Where the occupant of one side of a match comes from. */
export type SlotSource =
  /** Winners' round 1 only. Seeds run 1…size; a seed above `players` is a bye. */
  | { kind: "seed"; seed: number }
  | { kind: "winner"; of: MatchKey }
  | { kind: "loser"; of: MatchKey };

export interface BracketMatch {
  key: MatchKey;
  a: SlotSource;
  b: SlotSource;
  /** Played to the comp's final race: the last W round in single elimination, both GF rounds in double. */
  final: boolean;
}

export interface Bracket {
  format: CompFormat;
  /** How many players were drawn (n). Single: 3–64. Double: 4–64. */
  players: number;
  /** The next power of two ≥ players. */
  size: number;
  /** Double elimination only: a reset final (GF round 2) exists. Always false for single. */
  gfReset: boolean;
  /** Every match, ordered so that a match comes after every match that feeds it. */
  matches: readonly BracketMatch[];
}

/** One side of a match: a player, a bye, or null = not known yet. */
export type Occupant = { kind: "player"; playerId: string } | { kind: "bye" } | null;

/**
 *   waiting    — a side isn't known yet
 *   ready      — both sides are players; not started
 *   on_table   — being played. Only the server sets this (and sets it back to ready); the engine
 *                keeps it as it finds it and treats it as "started"
 *   done       — has a winner: played, or a walkover
 *   bye        — at least one side is a bye: settled without play (winner = the player's side, or
 *                null when both sides are byes). Never shown as a match to play
 *   not_needed — the reset final, once the winners' bracket winner has won the first final
 */
export type MatchStatus = "waiting" | "ready" | "on_table" | "done" | "bye" | "not_needed";

export interface MatchState {
  key: MatchKey;
  a: Occupant;
  b: Occupant;
  status: MatchStatus;
  winner: Side | null;
  /** Frames won. Null on a walkover, a bye, or when staff recorded only who won. */
  aFrames: number | null;
  bFrames: number | null;
  /** Won because the opponent withdrew. */
  walkover: boolean;
}

export interface MatchResult {
  winner: Side;
  aFrames: number | null;
  bFrames: number | null;
}

/** Players who share a place are listed together: single elimination has two 3rds, four 5ths… */
export interface Placing {
  place: number;
  playerIds: string[];
}

export type BracketErrorCode =
  /** Too few or too many players for the format. */
  | "bad_players"
  /** The match isn't one the bracket has. */
  | "unknown_match"
  /** A result for a match that isn't ready or on a table (or, for a change, isn't done by play). */
  | "not_playable"
  /** A change to a result whose later matches have been started. */
  | "later_played";

export class BracketError extends Error {
  readonly code: BracketErrorCode;
  constructor(code: BracketErrorCode, message: string) {
    super(message);
    this.name = "BracketError";
    this.code = code;
  }
}
