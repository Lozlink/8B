import "server-only";
import {
  BracketError,
  applyWithdrawals,
  buildBracket,
  canChangeResult,
  champion,
  changeResult,
  isComplete,
  matchCode,
  placings,
  playerLimits,
  recordResult,
  roundName,
  shuffle,
  startBracket,
  type Bracket,
  type BracketMatch,
  type BracketSide,
  type CompFormat,
  type MatchKey,
  type MatchResult,
  type MatchState,
  type MatchStatus,
  type Occupant,
  type Side,
  type SlotSource,
} from "@/lib/comps";
import type {
  CompDTO,
  CompFeeState,
  CompHoldDTO,
  CompMatchDTO,
  CompPlayerDTO,
  CompPrizeDTO,
  CompSideDTO,
  CompStatus,
  CompSummaryDTO,
  FloorCompHoldDTO,
} from "@/lib/domain/types";
import { audit } from "./audit";
import type { Actor, Manager } from "./auth";
import { PG, db, pgCode, withTx, type Db, type Tx } from "./db";
import { writeMovement } from "./drawer";
import { AppError, badRequest, conflict, notFound } from "./errors";
import { CUSTOMER_NAME_MAX, lockFreeTable, openCompEntrySale } from "./sessions";

/*
 * Comps: single and double elimination, run from the staff app (docs/BATCH4-SPEC.md, Part 2).
 * The bracket itself comes from lib/comps; this file stores what it works out (comp_matches) and
 * everything around it: players, fees, table holds, prizes.
 *
 *   - Every change locks the comp's row first, so two iPads take turns, and writes its audit row
 *     (entity `comp`) in the same transaction.
 *   - Nothing is deleted: comps are cancelled, players withdrawn, holds released, and the rows of
 *     an abandoned draw stay under their old `draw` number.
 *   - A fee is never stored on the player. It is read from the entry-fee lines
 *     (session_items.comp_player_id) and the bills they sit on, so taking a line off, voiding the
 *     sale or refunding it in full makes it unpaid again by itself (see `fees`).
 *   - The bracket's shape is rebuilt from the comp's row (drawn_players, format, gf_reset); the
 *     position is the current draw's comp_matches rows. A change hands both to the engine and
 *     writes back every row that came out different.
 *
 * May import sessions.ts (lockFreeTable, openCompEntrySale) and drawer.ts. Must not be imported
 * by sessions.ts: the table-hold check sessions.ts needs is `heldForComp` in repo.ts.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COMP_NAME_MAX = 60;
const PLAYER_NAME_MAX = 30;
const RACE_MIN = 1;
const RACE_MAX = 15;
const FEE_MAX_CENTS = 100_000;
const FRAMES_MAX = 30;
const REASON_MIN = 3;
const REASON_MAX = 500;
/** cash_movements.reason's limit (drawer.ts). */
const PRIZE_REASON_MAX = 200;
/** Finished and cancelled comps on the staff list. */
const RECENT_OVER = 20;

const COMP_BUSY_MESSAGE = "Someone else is changing this comp right now. Give it a few seconds and try again.";

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface CompRow {
  id: string;
  name: string;
  starts_at: Date;
  format: CompFormat;
  race_to: number;
  final_race_to: number;
  gf_reset: boolean;
  entry_fee_cents: number;
  listed: boolean;
  status: CompStatus;
  draw: number;
  drawn_players: number | null;
  created_at: Date;
}

/** A comp with how many players are in, for the lists. */
export interface CompListRow extends CompRow {
  player_count: number;
}

export interface PlayerRow {
  id: string;
  display_name: string;
  seed: number | null;
  status: "entered" | "withdrawn";
  fee_waived_at: Date | null;
}

export interface MatchRow {
  id: string;
  comp_id: string;
  bracket: BracketSide;
  round: number;
  slot: number;
  a_player_id: string | null;
  b_player_id: string | null;
  a_bye: boolean;
  b_bye: boolean;
  status: MatchStatus;
  winner: Side | null;
  a_frames: number | null;
  b_frames: number | null;
  walkover: boolean;
  table_id: string | null;
  table_name: string | null;
  started_at: Date | null;
  started_by: string | null;
  a_name: string | null;
  b_name: string | null;
}

interface FeeLineRow {
  player_id: string;
  session_id: string;
  status: string;
  cents: number;
  settled_cents: number | null;
  refunded_cents: number;
}

interface HoldRow {
  table_id: string;
  table_name: string;
  match_id: string | null;
}

interface PrizeRow {
  id: string;
  place: number;
  player_id: string;
  player_name: string;
  amount_cents: number;
  at: Date;
  by_name: string;
  voided_at: Date | null;
}

/** Comps with how many players are in. Add a where clause. */
export const COMP_LIST = (q: Db) => q`
  select c.*,
         (select count(*)::int from public.comp_players p where p.comp_id = c.id and p.status = 'entered') as player_count
  from public.comps c`;

/** The current draw's matches (join on comps.draw), with table and player names. */
const MATCH_SELECT = (q: Db) => q`
  select m.id, m.comp_id, m.bracket, m.round, m.slot, m.a_player_id, m.b_player_id, m.a_bye, m.b_bye, m.status, m.winner,
         m.a_frames, m.b_frames, m.walkover, m.table_id, t.name as table_name, m.started_at, m.started_by,
         pa.display_name as a_name, pb.display_name as b_name
  from public.comp_matches m
  join public.comps c on c.id = m.comp_id and m.draw = c.draw
  left join public.tables t on t.id = m.table_id
  left join public.comp_players pa on pa.id = m.a_player_id
  left join public.comp_players pb on pb.id = m.b_player_id`;

export async function loadPlayers(q: Db, compId: string): Promise<PlayerRow[]> {
  return q<PlayerRow[]>`
    select id, display_name, seed, status, fee_waived_at
    from public.comp_players where comp_id = ${compId}
    order by added_at, id`;
}

/**
 * Entry-fee lines still on a bill that counts: not voided, and not a paid bill refunded in full
 * (that money went back, so the fee is as good as never paid).
 */
async function feeLines(q: Db, compId: string): Promise<FeeLineRow[]> {
  return q<FeeLineRow[]>`
    select i.comp_player_id as player_id, i.session_id, s.status, (i.unit_cents * i.quantity)::int as cents,
           s.settled_cents, s.refunded_cents
    from public.session_items i
    join public.comp_players p on p.id = i.comp_player_id
    join public.sessions s on s.id = i.session_id
    where p.comp_id = ${compId} and i.removed_at is null and s.status <> 'void'
      and not (s.status = 'paid' and coalesce(s.settled_cents, 0) > 0 and s.refunded_cents >= s.settled_cents)
    order by i.added_at, i.id`;
}

async function holdRows(q: Db, compId: string): Promise<HoldRow[]> {
  return q<HoldRow[]>`
    select h.table_id, t.name as table_name, m.id as match_id
    from public.comp_tables h
    join public.tables t on t.id = h.table_id
    left join public.comp_matches m on m.table_id = h.table_id and m.comp_id = h.comp_id and m.status = 'on_table'
    where h.comp_id = ${compId} and h.released_at is null
    order by t.sort_order, t.name`;
}

async function prizeRows(q: Db, compId: string): Promise<PrizeRow[]> {
  return q<PrizeRow[]>`
    select m.id, m.comp_place as place, m.comp_player_id as player_id, p.display_name as player_name, m.amount_cents,
           m.at, s.name as by_name, m.voided_at
    from public.cash_movements m
    join public.comp_players p on p.id = m.comp_player_id
    join public.staff s on s.id = m.created_by
    where m.comp_id = ${compId}
    order by m.at, m.id`;
}

// ---------------------------------------------------------------------------
// The bracket: rows <-> engine
// ---------------------------------------------------------------------------

export interface Draw {
  bracket: Bracket;
  /** In `bracket.matches` order: rows[i], states[i] and bracket.matches[i] are the same match. */
  rows: MatchRow[];
  states: MatchState[];
}

const keyOf = (r: { bracket: BracketSide; round: number; slot: number }): MatchKey => ({ bracket: r.bracket, round: r.round, slot: r.slot });
const occupant = (playerId: string | null, bye: boolean): Occupant =>
  bye ? { kind: "bye" } : playerId ? { kind: "player", playerId } : null;
const playerOf = (o: Occupant): string | null => (o?.kind === "player" ? o.playerId : null);
const sameOccupant = (x: Occupant, y: Occupant): boolean =>
  x === null || y === null ? x === y : x.kind === y.kind && playerOf(x) === playerOf(y);
const sameState = (x: MatchState, y: MatchState): boolean =>
  sameOccupant(x.a, y.a) &&
  sameOccupant(x.b, y.b) &&
  x.status === y.status &&
  x.winner === y.winner &&
  x.aFrames === y.aFrames &&
  x.bFrames === y.bFrames &&
  x.walkover === y.walkover;

const toState = (r: MatchRow): MatchState => ({
  key: keyOf(r),
  a: occupant(r.a_player_id, r.a_bye),
  b: occupant(r.b_player_id, r.b_bye),
  status: r.status,
  winner: r.winner,
  aFrames: r.a_frames,
  bFrames: r.b_frames,
  walkover: r.walkover,
});

export const isDrawn = (c: CompRow): boolean => c.drawn_players !== null && c.draw > 0;

export function bracketOf(c: CompRow): Bracket {
  if (c.drawn_players === null) throw new Error(`comp ${c.id} hasn't been drawn`);
  return buildBracket({ players: c.drawn_players, format: c.format, gfReset: c.gf_reset });
}

/** The draw that stands, from its rows. Null before the draw. */
export function assembleDraw(c: CompRow, rows: readonly MatchRow[]): Draw | null {
  if (!isDrawn(c)) return null;
  const bracket = bracketOf(c);
  const byCode = new Map(rows.map((r) => [matchCode(keyOf(r)), r]));
  const ordered = bracket.matches.map((bm) => {
    const r = byCode.get(matchCode(bm.key));
    if (!r) throw new Error(`comp ${c.id} draw ${c.draw} has no row for ${matchCode(bm.key)}`);
    return r;
  });
  return { bracket, rows: ordered, states: ordered.map(toState) };
}

export async function loadDraw(q: Db, c: CompRow): Promise<Draw | null> {
  if (!isDrawn(c)) return null;
  return assembleDraw(c, await q<MatchRow[]>`${MATCH_SELECT(q)} where m.comp_id = ${c.id}`);
}

/** Frames needed to win this match. */
const raceOf = (c: CompRow, bm: BracketMatch): number => (bm.final ? c.final_race_to : c.race_to);

/**
 * The race a match is (or was) played to. A race changed mid-comp applies to matches not played
 * yet; one already played keeps its own, which is the winner's frames (a result with frames always
 * has the winner on exactly the race).
 */
function raceOfMatch(c: CompRow, bm: BracketMatch, r: MatchRow): number {
  if (r.status === "done" && !r.walkover && r.winner) {
    const won = r.winner === "a" ? r.a_frames : r.b_frames;
    if (won !== null) return won;
  }
  return raceOf(c, bm);
}

/** A match on a table, or one with a played result (a walkover isn't one): the draw is fixed. */
const fixesTheDraw = (r: { status: MatchStatus; walkover: boolean }): boolean =>
  r.status === "on_table" || (r.status === "done" && !r.walkover);

/** Turns the engine's refusals into answers staff can act on. */
function fromBracketError(e: unknown): unknown {
  if (!(e instanceof BracketError)) return e;
  switch (e.code) {
    case "later_played":
      return conflict("Matches after this one have been played. Change those first.");
    case "not_playable":
      return conflict("That match can't take a result right now. Refresh and check the board.");
    case "unknown_match":
      return notFound("That match isn't in this comp's draw.");
    case "bad_players":
      return conflict("The draw doesn't work with this many players.");
  }
}

function engine<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw fromBracketError(e);
  }
}

/**
 * Writes back every match whose state the engine changed. A match keeps its table (and when it
 * started) while it is on one, and once it has been played there; anything else (a walkover, a
 * match sent back to waiting) comes off it. A match that has just been settled is stamped as
 * finished now, by `actor`. Returns the codes of the matches that changed.
 */
async function writeBack(tx: Tx, actor: Actor, draw: Draw, next: readonly MatchState[]): Promise<string[]> {
  const nextByCode = new Map(next.map((s) => [matchCode(s.key), s]));
  const changed: string[] = [];
  for (let i = 0; i < draw.rows.length; i++) {
    const row = draw.rows[i];
    const before = draw.states[i];
    const code = matchCode(before.key);
    const after = nextByCode.get(code);
    if (!after) throw new Error(`the bracket engine dropped match ${code}`);
    if (sameState(before, after)) continue;
    const keepTable = fixesTheDraw(after);
    const done = after.status === "done";
    await tx`
      update public.comp_matches set
        a_player_id = ${playerOf(after.a)}, b_player_id = ${playerOf(after.b)},
        a_bye = ${after.a?.kind === "bye"}, b_bye = ${after.b?.kind === "bye"},
        status = ${after.status}, winner = ${after.winner}, a_frames = ${after.aFrames}, b_frames = ${after.bFrames},
        walkover = ${after.walkover},
        table_id = ${keepTable ? row.table_id : null},
        started_at = ${keepTable ? row.started_at : null}, started_by = ${keepTable ? row.started_by : null},
        finished_at = case when ${done}::boolean then now() end, finished_by = ${done ? actor.staffId : null}
      where id = ${row.id}`;
    changed.push(code);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const compNotFound = () => notFound("That comp isn't there. Reload the comps list.");
const playerNotFound = () => notFound("That player isn't in this comp.");
const matchNotFound = () => notFound("That match isn't in this comp's draw.");

/** What staff typed, made fit to keep: control characters and runs of spaces become one space, ends trimmed. */
function cleanText(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const shorten = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`);

/** 1st, 2nd, 3rd, 4th … 11th, 12th, 13th … 21st. */
export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

/** "Comp prize: Friday Night 8-Ball, 1st, Sam", the comp's name shortened if it has to be. */
export function prizeReason(compName: string, place: number, playerName: string): string {
  const head = "Comp prize: ";
  const tail = `, ${ordinal(place)}, ${playerName}`;
  return `${head}${shorten(compName, PRIZE_REASON_MAX - head.length - tail.length)}${tail}`;
}

function cleanReason(raw: string, what: string): string {
  const reason = raw.trim();
  if (reason.length < REASON_MIN) throw badRequest(`Say why ${what}.`);
  if (reason.length > REASON_MAX) throw badRequest(`A reason can be ${REASON_MAX} characters at most.`);
  return reason;
}

const listNames = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** Locks the comp's row: every change to a comp takes it first, so two iPads take turns. */
async function lockComp(tx: Tx, id: string): Promise<CompRow> {
  if (!UUID_RE.test(id)) throw compNotFound();
  await tx`set local lock_timeout = '4s'`;
  let row: CompRow | undefined;
  try {
    [row] = await tx<CompRow[]>`select * from public.comps where id = ${id} for update`;
  } catch (e) {
    const code = pgCode(e);
    if (code === PG.LOCK_NOT_AVAILABLE || code === "QUERY_TIMEOUT") throw new AppError(409, "busy", COMP_BUSY_MESSAGE);
    throw e;
  }
  if (!row) throw compNotFound();
  return row;
}

function requireNotOver(c: CompRow): void {
  if (c.status === "finished") throw conflict("This comp has finished.");
  if (c.status === "cancelled") throw conflict("This comp was cancelled.");
}

function requireNotCancelled(c: CompRow): void {
  if (c.status === "cancelled") throw conflict("This comp was cancelled.");
}

function requireRunning(c: CompRow): void {
  requireNotOver(c);
  if (c.status !== "running") throw conflict("The comp hasn't been drawn yet.");
}

async function playerIn(tx: Tx, c: CompRow, playerId: string): Promise<PlayerRow> {
  if (!UUID_RE.test(playerId)) throw playerNotFound();
  const [p] = await tx<PlayerRow[]>`
    select id, display_name, seed, status, fee_waived_at from public.comp_players where id = ${playerId} and comp_id = ${c.id}`;
  if (!p) throw playerNotFound();
  return p;
}

const by = (a: Actor) => ({ actorStaffId: a.staffId, deviceLabel: a.deviceLabel });

// ---------------------------------------------------------------------------
// Fees: worked out from the entry lines, never stored
// ---------------------------------------------------------------------------

interface Fee {
  fee: CompFeeState;
  sessionId: string | null;
}

/**
 * Each player's fee, and the pool.
 *
 *   paid     a line on a paid bill. A bill refunded in full doesn't count at all (feeLines leaves
 *            it out), so its players are unpaid again; one refunded in part keeps its players
 *            paid, since nobody can tell whose fee went back.
 *   on_bill  a line on a bill not paid yet.
 *   waived / free / unpaid otherwise.
 *
 * The pool is, for each paid entry bill, its entry lines or what it kept after refunds, whichever
 * is less: a partial refund comes off the pool, and money for anything else on the bill doesn't
 * go into it.
 */
function fees(c: CompRow, players: readonly PlayerRow[], lines: readonly FeeLineRow[]): { byPlayer: Map<string, Fee>; poolCents: number } {
  const linesOf = new Map<string, FeeLineRow[]>();
  const paidBills = new Map<string, { entryCents: number; keptCents: number }>();
  for (const l of lines) {
    linesOf.set(l.player_id, [...(linesOf.get(l.player_id) ?? []), l]);
    if (l.status !== "paid") continue;
    const bill = paidBills.get(l.session_id) ?? { entryCents: 0, keptCents: Math.max(0, (l.settled_cents ?? 0) - l.refunded_cents) };
    bill.entryCents += l.cents;
    paidBills.set(l.session_id, bill);
  }
  let poolCents = 0;
  for (const b of paidBills.values()) poolCents += Math.min(b.entryCents, b.keptCents);
  const byPlayer = new Map<string, Fee>();
  for (const p of players) {
    const mine = linesOf.get(p.id) ?? [];
    const paid = mine.find((l) => l.status === "paid");
    // feeLines leaves out void bills, so anything else is still open: running, paused or awaiting payment.
    const open = mine.find((l) => l.status !== "paid");
    byPlayer.set(
      p.id,
      paid
        ? { fee: "paid", sessionId: paid.session_id }
        : open
          ? { fee: "on_bill", sessionId: open.session_id }
          : p.fee_waived_at
            ? { fee: "waived", sessionId: null }
            : c.entry_fee_cents === 0
              ? { fee: "free", sessionId: null }
              : { fee: "unpaid", sessionId: null },
    );
  }
  return { byPlayer, poolCents };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export function summaryOf(c: CompListRow, winnerName: string | null): CompSummaryDTO {
  return {
    id: c.id,
    name: c.name,
    startsAt: c.starts_at.toISOString(),
    format: c.format,
    status: c.status,
    entryFeeCents: c.entry_fee_cents,
    listed: c.listed,
    playerCount: c.player_count,
    winnerName,
  };
}

/** Who won each of these comps, for the lists. A comp the engine can't read is logged and left blank. */
export async function winnerNames(q: Db, comps: readonly CompRow[]): Promise<Map<string, string>> {
  const drawn = comps.filter((c) => isDrawn(c) && (c.status === "running" || c.status === "finished"));
  const out = new Map<string, string>();
  if (drawn.length === 0) return out;
  const rows = await q<MatchRow[]>`${MATCH_SELECT(q)} where m.comp_id = any(${drawn.map((c) => c.id)}::uuid[])`;
  const rowsOf = new Map<string, MatchRow[]>();
  for (const r of rows) rowsOf.set(r.comp_id, [...(rowsOf.get(r.comp_id) ?? []), r]);
  for (const c of drawn) {
    try {
      const d = assembleDraw(c, rowsOf.get(c.id) ?? []);
      const id = d ? champion(d.bracket, d.states) : null;
      if (!id || !d) continue;
      const r = d.rows.find((m) => m.a_player_id === id || m.b_player_id === id);
      const name = r ? (r.a_player_id === id ? r.a_name : r.b_name) : null;
      if (name) out.set(c.id, name);
    } catch (e) {
      console.error(`[comps] can't work out who won comp ${c.id}`, e);
    }
  }
  return out;
}

/** Comps that aren't over (soonest first), then the last 20 that are (newest first). */
export async function listComps(q: Db = db()): Promise<{ comps: CompSummaryDTO[] }> {
  const [live, over] = await Promise.all([
    q<CompListRow[]>`${COMP_LIST(q)} where c.status in ('scheduled', 'running') order by c.starts_at, c.created_at`,
    q<CompListRow[]>`${COMP_LIST(q)} where c.status in ('finished', 'cancelled') order by c.starts_at desc, c.created_at desc limit ${RECENT_OVER}`,
  ]);
  const rows = [...live, ...over];
  const winners = await winnerNames(q, rows);
  return { comps: rows.map((c) => summaryOf(c, winners.get(c.id) ?? null)) };
}

const sourceLabel = (src: SlotSource): string | null =>
  src.kind === "winner" ? `Winner of ${matchCode(src.of)}` : src.kind === "loser" ? `Loser of ${matchCode(src.of)}` : null;

function sideDTO(o: Occupant, src: SlotSource, frames: number | null, names: ReadonlyMap<string, string>): CompSideDTO {
  const playerId = playerOf(o);
  return {
    playerId,
    name: playerId ? (names.get(playerId) ?? null) : null,
    bye: o?.kind === "bye",
    from: o === null ? sourceLabel(src) : null,
    frames,
  };
}

/** Every match of the draw that stands, in bracket order (byes and the unneeded reset included). */
export function matchDTOs(c: CompRow, draw: Draw, names: ReadonlyMap<string, string>): CompMatchDTO[] {
  return draw.bracket.matches.map((bm, i): CompMatchDTO => {
    const r = draw.rows[i];
    const s = draw.states[i];
    return {
      id: r.id,
      code: matchCode(bm.key),
      bracket: bm.key.bracket,
      round: bm.key.round,
      slot: bm.key.slot,
      roundName: roundName(draw.bracket, bm.key),
      status: r.status,
      raceTo: raceOfMatch(c, bm, r),
      a: sideDTO(s.a, bm.a, r.a_frames, names),
      b: sideDTO(s.b, bm.b, r.b_frames, names),
      winner: r.winner,
      walkover: r.walkover,
      table: r.table_id ? { id: r.table_id, name: r.table_name ?? "" } : null,
      canChangeResult:
        c.status === "running" && r.status === "done" && !r.walkover && canChangeResult(draw.bracket, draw.states, bm.key),
    };
  });
}

export function placingsDTO(draw: Draw | null, names: ReadonlyMap<string, string>): CompDTO["placings"] {
  if (!draw) return [];
  return placings(draw.bracket, draw.states).map((p) => ({
    place: p.place,
    playerIds: [...p.playerIds],
    names: p.playerIds.map((id) => names.get(id) ?? ""),
  }));
}

export async function compRow(q: Db, id: string): Promise<CompListRow | null> {
  if (!UUID_RE.test(id)) return null;
  const [c] = await q<CompListRow[]>`${COMP_LIST(q)} where c.id = ${id}`;
  return c ?? null;
}

/** The comp screen: everything about one comp. */
export async function getComp(id: string, q: Db = db()): Promise<CompDTO> {
  const c = await compRow(q, id);
  if (!c) throw compNotFound();
  const [players, lines, draw, holds, prizes] = await Promise.all([
    loadPlayers(q, c.id),
    feeLines(q, c.id),
    loadDraw(q, c),
    holdRows(q, c.id),
    prizeRows(q, c.id),
  ]);
  const names = new Map(players.map((p) => [p.id, p.display_name]));
  const { byPlayer, poolCents } = fees(c, players, lines);
  const placed = placingsDTO(draw, names);
  const placeOf = new Map<string, number>();
  for (const p of placed) for (const id of p.playerIds) placeOf.set(id, p.place);
  const champ = draw ? champion(draw.bracket, draw.states) : null;

  return {
    ...summaryOf(c, champ ? (names.get(champ) ?? null) : null),
    raceTo: c.race_to,
    finalRaceTo: c.final_race_to,
    gfReset: c.gf_reset,
    players: players.map(
      (p): CompPlayerDTO => ({
        id: p.id,
        name: p.display_name,
        seed: p.seed,
        withdrawn: p.status === "withdrawn",
        fee: byPlayer.get(p.id)?.fee ?? "unpaid",
        feeSessionId: byPlayer.get(p.id)?.sessionId ?? null,
        place: placeOf.get(p.id) ?? null,
      }),
    ),
    matches: draw ? matchDTOs(c, draw, names) : [],
    holds: holds.map((h): CompHoldDTO => ({ tableId: h.table_id, tableName: h.table_name, matchId: h.match_id })),
    prizes: prizes.map(
      (p): CompPrizeDTO => ({
        id: p.id,
        place: p.place,
        playerId: p.player_id,
        playerName: p.player_name,
        amountCents: p.amount_cents,
        at: p.at.toISOString(),
        byName: p.by_name,
        voided: p.voided_at !== null,
      }),
    ),
    poolCents,
    paidOutCents: prizes.reduce((sum, p) => (p.voided_at ? sum : sum + p.amount_cents), 0),
    placings: placed,
    canRedraw: c.status === "running" && draw !== null && !draw.rows.some(fixesTheDraw),
  };
}

interface FloorHoldRow {
  table_id: string;
  comp_id: string;
  comp_name: string;
  format: CompFormat;
  gf_reset: boolean;
  drawn_players: number | null;
  race_to: number;
  final_race_to: number;
  match_id: string | null;
  bracket: BracketSide | null;
  round: number | null;
  slot: number | null;
  a_name: string | null;
  b_name: string | null;
}

/** Tables held for a comp right now, and the match on each, for `FloorDTO.compHolds`. */
export async function floorCompHolds(q: Db): Promise<FloorCompHoldDTO[]> {
  const rows = await q<FloorHoldRow[]>`
    select h.table_id, h.comp_id, c.name as comp_name, c.format, c.gf_reset, c.drawn_players, c.race_to, c.final_race_to,
           m.id as match_id, m.bracket, m.round, m.slot, pa.display_name as a_name, pb.display_name as b_name
    from public.comp_tables h
    join public.comps c on c.id = h.comp_id
    join public.tables t on t.id = h.table_id
    left join public.comp_matches m
      on m.table_id = h.table_id and m.comp_id = h.comp_id and m.draw = c.draw and m.status = 'on_table'
    left join public.comp_players pa on pa.id = m.a_player_id
    left join public.comp_players pb on pb.id = m.b_player_id
    where h.released_at is null
    order by t.sort_order, t.name`;
  const brackets = new Map<string, Bracket>();
  return rows.map((r): FloorCompHoldDTO => {
    let match: FloorCompHoldDTO["match"] = null;
    if (r.match_id && r.bracket && r.round !== null && r.slot !== null) {
      const key: MatchKey = { bracket: r.bracket, round: r.round, slot: r.slot };
      const code = matchCode(key);
      let name = code;
      let raceTo = r.race_to;
      // The floor must load whatever the engine thinks of a comp: fall back to the code and race.
      try {
        if (r.drawn_players === null) throw new Error(`comp ${r.comp_id} has a match on a table but no draw`);
        const players = r.drawn_players;
        const bracket =
          brackets.get(r.comp_id) ?? buildBracket({ players, format: r.format, gfReset: r.gf_reset });
        brackets.set(r.comp_id, bracket);
        name = roundName(bracket, key);
        if (bracket.matches.find((m) => matchCode(m.key) === code)?.final) raceTo = r.final_race_to;
      } catch (e) {
        console.error(`[comps] can't name comp ${r.comp_id}'s match ${code} for the floor`, e);
      }
      match = { id: r.match_id, code, roundName: name, aName: r.a_name ?? "", bName: r.b_name ?? "", raceTo };
    }
    return { tableId: r.table_id, compId: r.comp_id, compName: r.comp_name, match };
  });
}

// ---------------------------------------------------------------------------
// Setting up
// ---------------------------------------------------------------------------

/** What a comp is set up with (lib/client/api.ts CompDetailsInput). */
export interface CompDetails {
  name: string;
  /** ISO */
  startsAt: string;
  format: CompFormat;
  raceTo: number;
  finalRaceTo: number;
  gfReset: boolean;
  entryFeeCents: number;
  listed: boolean;
}

interface CleanDetails {
  name: string;
  startsAt: Date;
  format: CompFormat;
  raceTo: number;
  finalRaceTo: number;
  gfReset: boolean;
  entryFeeCents: number;
  listed: boolean;
}

function checkName(raw: string): string {
  const name = cleanText(raw);
  if (name.length < 1) throw badRequest("Give the comp a name.");
  if (name.length > COMP_NAME_MAX) throw badRequest(`A comp's name can be ${COMP_NAME_MAX} characters at most.`);
  return name;
}

function checkStart(raw: string): Date {
  const d = typeof raw === "string" && raw.trim() !== "" ? new Date(raw) : null;
  if (!d || Number.isNaN(d.getTime())) throw badRequest("Choose when the comp starts.");
  return d;
}

function checkFormat(raw: string): CompFormat {
  if (raw !== "single" && raw !== "double") throw badRequest("Choose single or double elimination.");
  return raw;
}

function checkRace(n: number, which: string): number {
  if (!Number.isInteger(n) || n < RACE_MIN || n > RACE_MAX) throw badRequest(`${which} can be a race to ${RACE_MIN}–${RACE_MAX} frames.`);
  return n;
}

function checkFee(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > FEE_MAX_CENTS) throw badRequest("Enter an entry fee from $0 to $1,000.");
  return n;
}

function checkFlag(v: boolean, what: string): boolean {
  if (typeof v !== "boolean") throw badRequest(`Say whether ${what}.`);
  return v;
}

/** Checks whatever of the details was sent. */
function checkDetails(d: Partial<CompDetails>): Partial<CleanDetails> {
  const out: Partial<CleanDetails> = {};
  if (d.name !== undefined) out.name = checkName(d.name);
  if (d.startsAt !== undefined) out.startsAt = checkStart(d.startsAt);
  if (d.format !== undefined) out.format = checkFormat(d.format);
  if (d.raceTo !== undefined) out.raceTo = checkRace(d.raceTo, "A match");
  if (d.finalRaceTo !== undefined) out.finalRaceTo = checkRace(d.finalRaceTo, "The final");
  if (d.gfReset !== undefined) out.gfReset = checkFlag(d.gfReset, "the grand final has a reset");
  if (d.entryFeeCents !== undefined) out.entryFeeCents = checkFee(d.entryFeeCents);
  if (d.listed !== undefined) out.listed = checkFlag(d.listed, "it is shown on the website");
  return out;
}

const detailsOf = (c: CompRow): CleanDetails => ({
  name: c.name,
  startsAt: c.starts_at,
  format: c.format,
  raceTo: c.race_to,
  finalRaceTo: c.final_race_to,
  gfReset: c.gf_reset,
  entryFeeCents: c.entry_fee_cents,
  listed: c.listed,
});

const auditDetails = (d: Partial<CleanDetails>) => ({
  name: d.name,
  starts_at: d.startsAt?.toISOString(),
  format: d.format,
  race_to: d.raceTo,
  final_race_to: d.finalRaceTo,
  gf_reset: d.gfReset,
  entry_fee_cents: d.entryFeeCents,
  listed: d.listed,
});

/** Any staff member sets up a comp. */
export async function createComp(actor: Actor, input: CompDetails): Promise<{ compId: string }> {
  const d = checkDetails(input);
  if (
    d.name === undefined ||
    d.startsAt === undefined ||
    d.format === undefined ||
    d.raceTo === undefined ||
    d.finalRaceTo === undefined ||
    d.gfReset === undefined ||
    d.entryFeeCents === undefined ||
    d.listed === undefined
  ) {
    throw badRequest("Fill in every detail of the comp.");
  }
  const full: CleanDetails = {
    name: d.name,
    startsAt: d.startsAt,
    format: d.format,
    raceTo: d.raceTo,
    finalRaceTo: d.finalRaceTo,
    gfReset: d.gfReset,
    entryFeeCents: d.entryFeeCents,
    listed: d.listed,
  };
  return withTx(async (tx) => {
    const d = full;
    const [row] = await tx<{ id: string }[]>`
      insert into public.comps (name, starts_at, format, race_to, final_race_to, gf_reset, entry_fee_cents, listed, created_by)
      values (${d.name}, ${d.startsAt}, ${d.format}, ${d.raceTo}, ${d.finalRaceTo}, ${d.gfReset}, ${d.entryFeeCents}, ${d.listed},
              ${actor.staffId})
      returning id`;
    await audit(tx, { ...by(actor), action: "comp.create", entity: "comp", entityId: row.id, after: auditDetails(d) });
    return { compId: row.id };
  });
}

/**
 * Changes a comp's details. Before the draw, anything. Once drawn, only the name, start, listing
 * and races (a new race applies to matches not played yet). Over: nothing.
 */
export async function updateComp(actor: Actor, id: string, input: Partial<CompDetails>): Promise<CompDTO> {
  const sent = checkDetails(input);
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    const before = detailsOf(c);
    const next: CleanDetails = { ...before, ...sent };
    if (c.status === "running") {
      if (next.format !== before.format) throw conflict("The format can't change once the comp has been drawn.");
      if (next.gfReset !== before.gfReset) throw conflict("The grand final reset can't change once the comp has been drawn.");
      if (next.entryFeeCents !== before.entryFeeCents) throw conflict("The entry fee can't change once the comp has been drawn.");
    }
    const changed = (Object.keys(next) as (keyof CleanDetails)[]).filter((k) =>
      k === "startsAt" ? next.startsAt.getTime() !== before.startsAt.getTime() : next[k] !== before[k],
    );
    if (changed.length === 0) return;
    await tx`
      update public.comps set
        name = ${next.name}, starts_at = ${next.startsAt}, format = ${next.format}, race_to = ${next.raceTo},
        final_race_to = ${next.finalRaceTo}, gf_reset = ${next.gfReset}, entry_fee_cents = ${next.entryFeeCents}, listed = ${next.listed}
      where id = ${c.id}`;
    const pick = (d: CleanDetails): Partial<CleanDetails> => Object.fromEntries(changed.map((k) => [k, d[k]]));
    await audit(tx, {
      ...by(actor),
      action: "comp.update",
      entity: "comp",
      entityId: c.id,
      before: auditDetails(pick(before)),
      after: auditDetails(pick(next)),
    });
  });
  return getComp(id);
}

// ---------------------------------------------------------------------------
// Players
// ---------------------------------------------------------------------------

/**
 * Adds a player by display name, before the draw. Names are unique in a comp whatever the capitals;
 * a name that was taken out is put back in.
 */
export async function addCompPlayer(actor: Actor, id: string, rawName: string): Promise<CompDTO> {
  const name = cleanText(typeof rawName === "string" ? rawName : "");
  if (name.length < 1) throw badRequest("Type the player's name.");
  if (name.length > PLAYER_NAME_MAX) throw badRequest(`A player's name can be ${PLAYER_NAME_MAX} characters at most.`);
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    if (c.status !== "scheduled") throw conflict("Players can only be added before the draw. Undo the draw first.");
    const [{ n }] = await tx<{ n: number }[]>`
      select count(*)::int as n from public.comp_players where comp_id = ${c.id} and status = 'entered'`;
    const [same] = await tx<PlayerRow[]>`
      select id, display_name, seed, status, fee_waived_at from public.comp_players
      where comp_id = ${c.id} and lower(btrim(display_name)) = lower(btrim(${name}))`;
    if (same?.status === "entered") throw conflict(`${same.display_name} is already in.`);
    const { max } = playerLimits(c.format);
    if (n >= max) throw conflict(`A comp can take ${max} players at most.`);
    if (same) {
      await tx`
        update public.comp_players set status = 'entered', withdrawn_at = null, withdrawn_by = null, display_name = ${name}
        where id = ${same.id}`;
      await audit(tx, {
        ...by(actor),
        action: "comp.add_player",
        entity: "comp",
        entityId: c.id,
        before: { player_id: same.id, name: same.display_name, status: "withdrawn" },
        after: { player_id: same.id, name, status: "entered", back_in: true },
      });
      return;
    }
    const [p] = await tx<{ id: string }[]>`
      insert into public.comp_players (comp_id, display_name, added_by) values (${c.id}, ${name}, ${actor.staffId}) returning id`;
    await audit(tx, { ...by(actor), action: "comp.add_player", entity: "comp", entityId: c.id, after: { player_id: p.id, name } });
  });
  return getComp(id);
}

/**
 * Takes a player out. Before the draw they are simply left out of it. After it, every match of
 * theirs not yet played (and every one they would reach) is a walkover for the opponent, and a
 * match of theirs on a table comes off it. A fee they paid stays paid.
 */
export async function withdrawCompPlayer(actor: Actor, id: string, playerId: string): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    const p = await playerIn(tx, c, playerId);
    if (p.status === "withdrawn") throw conflict(`${p.display_name} has already been taken out.`);
    await tx`
      update public.comp_players set status = 'withdrawn', withdrawn_at = now(), withdrawn_by = ${actor.staffId}
      where id = ${p.id}`;
    let changed: string[] = [];
    let offTable: string | null = null;
    if (c.status === "running") {
      const draw = await loadDraw(tx, c);
      if (draw) {
        const withdrawn = new Set(
          (await tx<{ id: string }[]>`select id from public.comp_players where comp_id = ${c.id} and status = 'withdrawn'`).map((r) => r.id),
        );
        offTable =
          draw.rows.find((r) => r.status === "on_table" && (r.a_player_id === p.id || r.b_player_id === p.id))?.table_name ?? null;
        changed = await writeBack(tx, actor, draw, engine(() => applyWithdrawals(draw.bracket, draw.states, withdrawn)));
      }
    }
    await audit(tx, {
      ...by(actor),
      action: "comp.withdraw",
      entity: "comp",
      entityId: c.id,
      before: { player_id: p.id, name: p.display_name, status: "entered" },
      after: { player_id: p.id, status: "withdrawn", matches: changed.length ? changed : undefined, off_table: offTable ?? undefined },
    });
  });
  return getComp(id);
}

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

/**
 * Opens ONE counter sale with an entry line per player ("Comp entry: Sam") at the comp's fee, each
 * linked to its player. Every player must be in, and have nothing paid, waived or on a bill.
 */
export async function takeCompFees(actor: Actor, id: string, playerIds: readonly string[]): Promise<{ sessionId: string; comp: CompDTO }> {
  if (!Array.isArray(playerIds) || playerIds.length === 0) throw badRequest("Choose who is paying.");
  const wanted = new Set(playerIds);
  if (wanted.size !== playerIds.length) throw badRequest("A player is in the list twice.");
  const sessionId = await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotCancelled(c);
    if (c.entry_fee_cents === 0) throw conflict("This comp is free to enter.");
    const players = await loadPlayers(tx, c.id);
    const { byPlayer } = fees(c, players, await feeLines(tx, c.id));
    for (const pid of wanted) if (!players.some((p) => p.id === pid)) throw playerNotFound();
    // In the order they were added, whatever order they were picked in.
    const paying = players.filter((p) => wanted.has(p.id));
    for (const p of paying) {
      if (p.status === "withdrawn") throw conflict(`${p.display_name} has been taken out of the comp.`);
      const fee = byPlayer.get(p.id)?.fee;
      if (fee === "paid") throw conflict(`${p.display_name} has already paid.`);
      if (fee === "on_bill") throw conflict(`${p.display_name}'s fee is already on a bill.`);
      if (fee === "waived") throw conflict(`${p.display_name}'s fee was waived.`);
    }
    const sale = await openCompEntrySale(
      tx,
      actor,
      paying.map((p) => ({ compPlayerId: p.id, name: `Comp entry: ${p.display_name}`, amountCents: c.entry_fee_cents })),
      shorten(c.name, CUSTOMER_NAME_MAX),
    );
    await audit(tx, {
      ...by(actor),
      action: "comp.take_fees",
      entity: "comp",
      entityId: c.id,
      after: {
        session_id: sale.sessionId,
        players: paying.map((p) => ({ id: p.id, name: p.display_name })),
        fee_cents: c.entry_fee_cents,
        total_cents: c.entry_fee_cents * paying.length,
      },
    });
    return sale.sessionId;
  });
  return { sessionId, comp: await getComp(id) };
}

/** A manager (PIN checked by the route) lets a player in without paying. */
export async function waiveCompFee(actor: Actor, manager: Manager, id: string, playerId: string, reasonIn: string): Promise<CompDTO> {
  const reason = cleanReason(reasonIn, "the fee is being waived");
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotCancelled(c);
    const p = await playerIn(tx, c, playerId);
    if (p.status === "withdrawn") throw conflict(`${p.display_name} has been taken out of the comp.`);
    const { byPlayer } = fees(c, [p], await feeLines(tx, c.id));
    const fee = byPlayer.get(p.id)?.fee;
    if (fee === "free") throw conflict("This comp is free to enter.");
    if (fee === "waived") throw conflict(`${p.display_name}'s fee has already been waived.`);
    if (fee === "paid") throw conflict(`${p.display_name} has already paid.`);
    if (fee === "on_bill") throw conflict(`${p.display_name}'s fee is on a bill. Take it off the bill first.`);
    await tx`
      update public.comp_players set
        fee_waived_at = now(), fee_waived_by = ${actor.staffId}, fee_waive_approved_by = ${manager.id}, fee_waive_reason = ${reason}
      where id = ${p.id}`;
    await audit(tx, {
      ...by(actor),
      approvedByStaffId: manager.id,
      action: "comp.waive_fee",
      entity: "comp",
      entityId: c.id,
      before: { player_id: p.id, name: p.display_name, fee: "unpaid" },
      after: { player_id: p.id, fee: "waived", fee_cents: c.entry_fee_cents },
      reason,
    });
  });
  return getComp(id);
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * Holds free tables for the comp. Each goes through lockFreeTable (in service, no bill, not held),
 * in a fixed order so two holds can't deadlock. A table this comp already holds is left as it is.
 */
export async function holdCompTables(actor: Actor, id: string, tableIds: readonly string[]): Promise<CompDTO> {
  if (!Array.isArray(tableIds) || tableIds.length === 0) throw badRequest("Choose the tables to hold.");
  const ids = [...new Set(tableIds)].sort();
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    const held = new Set((await holdRows(tx, c.id)).map((h) => h.table_id));
    for (const tableId of ids) {
      if (held.has(tableId)) continue;
      const t = await lockFreeTable(tx, tableId);
      await tx`insert into public.comp_tables (comp_id, table_id, held_by) values (${c.id}, ${t.id}, ${actor.staffId})`;
      await audit(tx, { ...by(actor), action: "comp.hold_table", entity: "comp", entityId: c.id, after: { table_id: t.id, table: t.name } });
    }
  });
  return getComp(id);
}

/** Gives a held table back to normal use. Refused while a match is on it. */
export async function releaseCompTable(actor: Actor, id: string, tableId: string): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    const hold = UUID_RE.test(tableId) ? (await holdRows(tx, c.id)).find((h) => h.table_id === tableId) : undefined;
    if (!hold) throw conflict("That table isn't held for this comp.");
    if (hold.match_id) throw conflict(`A match is on ${hold.table_name}. Enter its result or take it off the table first.`);
    await tx`
      update public.comp_tables set released_at = now(), released_by = ${actor.staffId}
      where comp_id = ${c.id} and table_id = ${tableId} and released_at is null`;
    await audit(tx, {
      ...by(actor),
      action: "comp.release_table",
      entity: "comp",
      entityId: c.id,
      after: { table_id: tableId, table: hold.table_name },
    });
  });
  return getComp(id);
}

/** Releases every table the comp holds. Returns their names. */
async function releaseAll(tx: Tx, actor: Actor, compId: string): Promise<string[]> {
  const rows = await tx<{ name: string }[]>`
    update public.comp_tables h set released_at = now(), released_by = ${actor.staffId}
    from public.tables t
    where t.id = h.table_id and h.comp_id = ${compId} and h.released_at is null
    returning t.name`;
  return rows.map((r) => r.name).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
}

// ---------------------------------------------------------------------------
// The draw
// ---------------------------------------------------------------------------

/**
 * Draws the bracket at random from the players who are in. Allowed before any draw, and again (a
 * redraw) until a match has started. Each draw writes fresh rows under the next draw number; the
 * old draw's rows stay. Players who haven't paid are refused (409 `fees_unpaid`, with their names)
 * unless `allowUnpaid`.
 */
export async function drawComp(
  actor: Actor,
  id: string,
  opts: { allowUnpaid: boolean },
  random: () => number = Math.random,
): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    const redraw = c.status === "running";
    if (redraw) {
      const draw = await loadDraw(tx, c);
      if (draw?.rows.some(fixesTheDraw)) throw conflict("A match has started, so the draw is fixed.");
    }
    const players = await loadPlayers(tx, c.id);
    const inNow = players.filter((p) => p.status === "entered");
    const { min, max } = playerLimits(c.format);
    const kind = c.format === "double" ? "Double" : "Single";
    if (inNow.length < min) {
      throw conflict(`${kind} elimination needs at least ${min} players. ${inNow.length === 0 ? "Nobody is in yet." : `There ${inNow.length === 1 ? "is" : "are"} ${inNow.length}.`}`);
    }
    if (inNow.length > max) throw conflict(`A comp can take ${max} players at most. There are ${inNow.length}.`);

    const { byPlayer } = fees(c, inNow, await feeLines(tx, c.id));
    const unpaid = inNow.filter((p) => {
      const fee = byPlayer.get(p.id)?.fee;
      return fee === "unpaid" || fee === "on_bill";
    });
    const unpaidNames = unpaid.map((p) => p.display_name);
    if (unpaid.length > 0 && !opts.allowUnpaid) {
      throw new AppError(409, "fees_unpaid", `${listNames(unpaidNames)} ${unpaid.length === 1 ? "hasn't" : "haven't"} paid.`, {
        names: unpaidNames,
      });
    }

    const seeded = shuffle(
      inNow.map((p) => p.id),
      random,
    );
    const bracket = engine(() => buildBracket({ players: seeded.length, format: c.format, gfReset: c.gf_reset }));
    const states = engine(() => startBracket(bracket, seeded));
    const drawNo = c.draw + 1;
    const rows = states.map((s) => ({
      comp_id: c.id,
      draw: drawNo,
      bracket: s.key.bracket,
      round: s.key.round,
      slot: s.key.slot,
      a_player_id: playerOf(s.a),
      b_player_id: playerOf(s.b),
      a_bye: s.a?.kind === "bye",
      b_bye: s.b?.kind === "bye",
      status: s.status,
      winner: s.winner,
      a_frames: s.aFrames,
      b_frames: s.bFrames,
      walkover: s.walkover,
    }));
    await tx`insert into public.comp_matches ${tx(rows)}`;
    await tx`update public.comp_players set seed = null where comp_id = ${c.id} and seed is not null`;
    await tx`
      update public.comp_players p set seed = v.seed
      from unnest(${seeded}::uuid[], ${seeded.map((_, i) => i + 1)}::int[]) as v(id, seed)
      where p.id = v.id`;
    await tx`
      update public.comps set
        status = 'running', draw = ${drawNo}, drawn_players = ${seeded.length}, drawn_at = now(), drawn_by = ${actor.staffId}
      where id = ${c.id}`;
    const nameOf = new Map(inNow.map((p) => [p.id, p.display_name]));
    await audit(tx, {
      ...by(actor),
      action: "comp.draw",
      entity: "comp",
      entityId: c.id,
      before: redraw ? { draw: c.draw, players: c.drawn_players } : { status: c.status },
      after: {
        draw: drawNo,
        players: seeded.length,
        redraw: redraw || undefined,
        seeds: seeded.map((pid, i) => ({ seed: i + 1, id: pid, name: nameOf.get(pid) })),
        unpaid: unpaidNames.length ? unpaidNames : undefined,
      },
      reason: unpaidNames.length ? `Drawn with fees not paid: ${listNames(unpaidNames)}` : null,
    });
  });
  return getComp(id);
}

/** Throws the draw away (back to taking names) until a match has started. Its rows stay. */
export async function undoCompDraw(actor: Actor, id: string): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    if (c.status !== "running") throw conflict("The comp hasn't been drawn yet.");
    const draw = await loadDraw(tx, c);
    if (draw?.rows.some(fixesTheDraw)) throw conflict("A match has started, so the draw is fixed.");
    await tx`update public.comp_players set seed = null where comp_id = ${c.id} and seed is not null`;
    await tx`
      update public.comps set status = 'scheduled', drawn_players = null, drawn_at = null, drawn_by = null
      where id = ${c.id}`;
    await audit(tx, {
      ...by(actor),
      action: "comp.undo_draw",
      entity: "comp",
      entityId: c.id,
      before: { status: "running", draw: c.draw, players: c.drawn_players },
      after: { status: "scheduled" },
    });
  });
  return getComp(id);
}

// ---------------------------------------------------------------------------
// Matches
// ---------------------------------------------------------------------------

function notReady(status: MatchStatus): AppError {
  switch (status) {
    case "waiting":
      return conflict("That match is waiting for an earlier result.");
    case "on_table":
      return conflict("That match is already on a table.");
    case "done":
      return conflict("That match already has a result.");
    case "bye":
    case "not_needed":
      return conflict("That match doesn't need to be played.");
    case "ready":
      return conflict("That match isn't on a table.");
  }
}

/** The current draw and one match of it, by id. */
async function drawAndMatch(tx: Tx, c: CompRow, matchId: string): Promise<{ draw: Draw; index: number }> {
  const draw = await loadDraw(tx, c);
  const index = draw && UUID_RE.test(matchId) ? draw.rows.findIndex((r) => r.id === matchId) : -1;
  if (!draw || index < 0) throw matchNotFound();
  return { draw, index };
}

/** Puts a ready match on a table this comp holds that has no match on it. */
export async function startCompMatch(actor: Actor, id: string, matchId: string, tableId: string): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireRunning(c);
    const { draw, index } = await drawAndMatch(tx, c, matchId);
    const m = draw.rows[index];
    if (m.status !== "ready") throw notReady(m.status);
    const hold = UUID_RE.test(tableId) ? (await holdRows(tx, c.id)).find((h) => h.table_id === tableId) : undefined;
    if (!hold) throw conflict("That table isn't held for this comp. Hold it first.");
    if (hold.match_id) throw conflict(`${hold.table_name} already has a match on it.`);
    await tx`
      update public.comp_matches set status = 'on_table', table_id = ${tableId}, started_at = now(), started_by = ${actor.staffId}
      where id = ${m.id}`;
    await audit(tx, {
      ...by(actor),
      action: "comp.start_match",
      entity: "comp",
      entityId: c.id,
      after: { match_id: m.id, code: matchCode(keyOf(m)), table_id: tableId, table: hold.table_name },
    });
  });
  return getComp(id);
}

/** Takes a match back off its table without a result (it was put on by mistake). */
export async function unstartCompMatch(actor: Actor, id: string, matchId: string): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireRunning(c);
    const { draw, index } = await drawAndMatch(tx, c, matchId);
    const m = draw.rows[index];
    if (m.status !== "on_table") throw conflict("That match isn't on a table.");
    await tx`
      update public.comp_matches set status = 'ready', table_id = null, started_at = null, started_by = null
      where id = ${m.id}`;
    await audit(tx, {
      ...by(actor),
      action: "comp.unstart_match",
      entity: "comp",
      entityId: c.id,
      before: { match_id: m.id, code: matchCode(keyOf(m)), table_id: m.table_id, table: m.table_name },
      after: { status: "ready" },
    });
  });
  return getComp(id);
}

export interface ResultInput {
  winner: Side;
  /** Both or neither. */
  aFrames?: number | null;
  bFrames?: number | null;
}

/** Who won, and the frames if they were sent: the winner has exactly the race, the loser fewer. */
function checkResult(r: ResultInput, raceTo: number): MatchResult {
  if (r.winner !== "a" && r.winner !== "b") throw badRequest("Choose who won.");
  const a = r.aFrames ?? null;
  const b = r.bFrames ?? null;
  if (a === null && b === null) return { winner: r.winner, aFrames: null, bFrames: null };
  if (a === null || b === null) throw badRequest("Enter both players' frames, or neither.");
  for (const f of [a, b]) {
    if (!Number.isInteger(f) || f < 0 || f > FRAMES_MAX) throw badRequest(`Frames are a whole number from 0 to ${FRAMES_MAX}.`);
  }
  const [won, lost] = r.winner === "a" ? [a, b] : [b, a];
  if (won !== raceTo) throw badRequest(`It's a race to ${raceTo}, so the winner has ${raceTo} frames.`);
  if (lost >= raceTo) throw badRequest(`The loser has fewer than ${raceTo} frames.`);
  return { winner: r.winner, aFrames: a, bFrames: b };
}

const withdrawnIn = async (tx: Tx, compId: string): Promise<Set<string>> =>
  new Set((await tx<{ id: string }[]>`select id from public.comp_players where comp_id = ${compId} and status = 'withdrawn'`).map((r) => r.id));

/** A result as the audit log keeps it. */
const resultAudit = (winner: Side | null, aFrames: number | null, bFrames: number | null, m: MatchRow) => ({
  winner,
  winner_name: winner === "a" ? m.a_name : winner === "b" ? m.b_name : null,
  a_frames: aFrames,
  b_frames: bFrames,
});

/** Records who won a match that is ready or on a table, and carries it through the bracket. */
export async function recordCompResult(actor: Actor, id: string, matchId: string, input: ResultInput): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireRunning(c);
    const { draw, index } = await drawAndMatch(tx, c, matchId);
    const m = draw.rows[index];
    if (m.status !== "ready" && m.status !== "on_table") throw notReady(m.status);
    const result = checkResult(input, raceOf(c, draw.bracket.matches[index]));
    // Anyone who has withdrawn and is reached by this result gives the opponent a walkover.
    const withdrawn = await withdrawnIn(tx, c.id);
    const changed = await writeBack(tx, actor, draw, engine(() => recordResult(draw.bracket, draw.states, keyOf(m), result, withdrawn)));
    await audit(tx, {
      ...by(actor),
      action: "comp.result",
      entity: "comp",
      entityId: c.id,
      before: { match_id: m.id, code: matchCode(keyOf(m)), status: m.status, table: m.table_name ?? undefined },
      after: { ...resultAudit(result.winner, result.aFrames, result.bFrames, m), matches: changed },
    });
  });
  return getComp(id);
}

/**
 * A manager (PIN checked by the route) changes a played result, while nothing it fed has been put
 * on a table or played. The matches it fed are worked out again.
 */
export async function changeCompResult(
  actor: Actor,
  manager: Manager,
  id: string,
  matchId: string,
  input: ResultInput,
  reasonIn: string,
): Promise<CompDTO> {
  const reason = cleanReason(reasonIn, "the result is being changed");
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireRunning(c);
    const { draw, index } = await drawAndMatch(tx, c, matchId);
    const m = draw.rows[index];
    if (m.status !== "done" || m.walkover) throw conflict("Only a result that was played can be changed.");
    const result = checkResult(input, raceOfMatch(c, draw.bracket.matches[index], m));
    const withdrawn = await withdrawnIn(tx, c.id);
    const next = engine(() => changeResult(draw.bracket, draw.states, keyOf(m), result, withdrawn));
    const changed = await writeBack(tx, actor, draw, next);
    await audit(tx, {
      ...by(actor),
      approvedByStaffId: manager.id,
      action: "comp.change_result",
      entity: "comp",
      entityId: c.id,
      before: { match_id: m.id, code: matchCode(keyOf(m)), ...resultAudit(m.winner, m.a_frames, m.b_frames, m) },
      after: { ...resultAudit(result.winner, result.aFrames, result.bFrames, m), matches: changed },
      reason,
    });
  });
  return getComp(id);
}

// ---------------------------------------------------------------------------
// Prizes, finishing, cancelling
// ---------------------------------------------------------------------------

export interface PrizeInput {
  /** Made by the iPad once per prize and kept across retries (drawer.ts recordMovement). */
  movementId: string;
  playerId: string;
  place: number;
  amountCents: number;
}

/**
 * Pays a prize out of the cash drawer: a paid out with the reason "Comp prize: <comp>, 1st, Sam"
 * and the comp's columns set. Sent again with the same movement id, it answers without paying twice.
 * One prize per player: a second is refused until the first is voided. Players who share a place
 * are each paid their own.
 */
export async function payCompPrize(actor: Actor, id: string, prize: PrizeInput): Promise<CompDTO> {
  if (typeof prize.movementId !== "string" || !UUID_RE.test(prize.movementId)) throw badRequest("Invalid id");
  if (!Number.isInteger(prize.place) || prize.place < 1 || prize.place > 64) throw badRequest("Choose a place from 1st to 64th.");
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    if (c.status === "cancelled") throw conflict("This comp was cancelled.");
    if (c.status === "scheduled") throw conflict("Prizes are paid once the comp has been drawn.");
    const p = await playerIn(tx, c, prize.playerId);
    // One prize per player. The same entry sent again (same id) answers as before, below.
    const [earlier] = await tx<{ amount_cents: number; comp_place: number }[]>`
      select amount_cents, comp_place from public.cash_movements
      where comp_id = ${c.id} and comp_player_id = ${p.id} and voided_at is null and id <> ${prize.movementId}::uuid
      limit 1`;
    if (earlier) {
      throw conflict(
        `${p.display_name} has already been paid ${dollars(earlier.amount_cents)} for ${ordinal(earlier.comp_place)} in this comp. Void that paid out first if it was a mistake.`,
      );
    }
    const { created } = await writeMovement(tx, actor, {
      id: prize.movementId,
      kind: "out",
      amountCents: prize.amountCents,
      reason: prizeReason(c.name, prize.place, p.display_name),
      comp: { compId: c.id, playerId: p.id, place: prize.place },
    });
    if (!created) return;
    await audit(tx, {
      ...by(actor),
      action: "comp.prize",
      entity: "comp",
      entityId: c.id,
      after: { movement_id: prize.movementId, player_id: p.id, name: p.display_name, place: prize.place, amount_cents: prize.amountCents },
    });
  });
  return getComp(id);
}

/** Ends a comp whose bracket is complete, and releases every table it holds. */
export async function finishComp(actor: Actor, id: string): Promise<CompDTO> {
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireRunning(c);
    const draw = await loadDraw(tx, c);
    if (!draw) throw conflict("The comp hasn't been drawn yet.");
    const left = draw.rows.filter((r) => r.status === "waiting" || r.status === "ready" || r.status === "on_table").length;
    const onTable = draw.rows.filter((r) => r.status === "on_table").length;
    if (!isComplete(draw.bracket, draw.states) || onTable > 0) {
      throw conflict(
        left > 0
          ? `${left} ${left === 1 ? "match is" : "matches are"} still to be played.`
          : "A match is still on a table. Enter its result first.",
      );
    }
    const champ = champion(draw.bracket, draw.states);
    await tx`update public.comps set status = 'finished', finished_at = now(), finished_by = ${actor.staffId} where id = ${c.id}`;
    const released = await releaseAll(tx, actor, c.id);
    const winner = champ ? draw.rows.find((r) => r.a_player_id === champ || r.b_player_id === champ) : undefined;
    await audit(tx, {
      ...by(actor),
      action: "comp.finish",
      entity: "comp",
      entityId: c.id,
      before: { status: c.status },
      after: {
        status: "finished",
        winner_id: champ,
        winner: winner ? (winner.a_player_id === champ ? winner.a_name : winner.b_name) : undefined,
        released: released.length ? released : undefined,
      },
    });
  });
  return getComp(id);
}

/**
 * A manager (PIN checked by the route) calls the comp off: matches on tables come off them and
 * every table is released. Entry fees are left alone: refund those bills the usual way.
 */
export async function cancelComp(actor: Actor, manager: Manager, id: string, reasonIn: string): Promise<CompDTO> {
  const reason = cleanReason(reasonIn, "the comp is being cancelled");
  await withTx(async (tx) => {
    const c = await lockComp(tx, id);
    requireNotOver(c);
    const offTables = await tx<{ id: string }[]>`
      update public.comp_matches set status = 'ready', table_id = null, started_at = null, started_by = null
      where comp_id = ${c.id} and status = 'on_table'
      returning id`;
    const released = await releaseAll(tx, actor, c.id);
    await tx`
      update public.comps set
        status = 'cancelled', cancelled_at = now(), cancelled_by = ${actor.staffId}, cancel_approved_by = ${manager.id},
        cancel_reason = ${reason}
      where id = ${c.id}`;
    await audit(tx, {
      ...by(actor),
      approvedByStaffId: manager.id,
      action: "comp.cancel",
      entity: "comp",
      entityId: c.id,
      before: { status: c.status },
      after: {
        status: "cancelled",
        released: released.length ? released : undefined,
        matches_off_tables: offTables.length ? offTables.map((m) => m.id) : undefined,
      },
      reason,
    });
  });
  return getComp(id);
}
