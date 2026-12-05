/**
 * What the comp screens show: the board, the bracket's columns, fee chips, the set-up form, results
 * and prizes. Pure: no I/O, no clock (the time is passed in).
 */
import { playerLimits } from "@/lib/comps";
import type { CompFormat, Side } from "@/lib/comps/types";
import type {
  CompDTO,
  CompFeeState,
  CompHoldDTO,
  CompMatchDTO,
  CompPlayerDTO,
  CompSideDTO,
  CompStatus,
  CompSummaryDTO,
  FloorDTO,
  TableDTO,
} from "@/lib/domain/types";
import { formatCents } from "@/lib/pricing";
import { ApiError, type CompDetailsInput } from "./api";
import { isoToLocalInput, localInputToIso } from "./local-time";
import { centsToField, parseCents } from "./money";

/** The same names as the Badge tones in components/ui, so a chip reuses them. */
export type ChipTone = "neutral" | "awaiting" | "paid" | "running" | "void";

// ---------------------------------------------------------------------------
// Words for states
// ---------------------------------------------------------------------------

const FEE: Record<CompFeeState, { label: string; tone: ChipTone }> = {
  free: { label: "Free", tone: "neutral" },
  unpaid: { label: "Unpaid", tone: "awaiting" },
  on_bill: { label: "On a bill", tone: "neutral" },
  paid: { label: "Paid", tone: "paid" },
  waived: { label: "Waived", tone: "neutral" },
};

/** What a player's fee chip says. The words carry it; the tone only backs them up. */
export function feeChip(fee: CompFeeState): { label: string; tone: ChipTone } {
  return FEE[fee];
}

const STATUS: Record<CompStatus, { label: string; tone: ChipTone }> = {
  scheduled: { label: "Taking names", tone: "neutral" },
  running: { label: "Running", tone: "running" },
  finished: { label: "Finished", tone: "paid" },
  cancelled: { label: "Cancelled", tone: "void" },
};

export function compStatus(status: CompStatus): { label: string; tone: ChipTone } {
  return STATUS[status];
}

export function isOver(status: CompStatus): boolean {
  return status === "finished" || status === "cancelled";
}

export function formatName(format: CompFormat): string {
  return format === "double" ? "Double elimination" : "Single elimination";
}

/** "$10.00 entry" or "Free entry". */
export function feeText(entryFeeCents: number): string {
  return entryFeeCents > 0 ? `${formatCents(entryFeeCents)} entry` : "Free entry";
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 23 → "23rd". */
export function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  const s = n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${s}`;
}

/** Splits the API's list (not over, soonest first; then over, newest first) into its two halves. */
export function splitComps(list: readonly CompSummaryDTO[]): { current: CompSummaryDTO[]; past: CompSummaryDTO[] } {
  return { current: list.filter((c) => !isOver(c.status)), past: list.filter((c) => isOver(c.status)) };
}

// ---------------------------------------------------------------------------
// Matches
// ---------------------------------------------------------------------------

/** A side's name, or a bye, or where it comes from while it isn't known. */
export function sideLabel(side: Pick<CompSideDTO, "name" | "bye" | "from">): string {
  if (side.name) return side.name;
  if (side.bye) return "Bye";
  return side.from ?? "To be decided";
}

/** "Semi-final · Sam v Jo · race to 2" */
export function matchLine(m: Pick<CompMatchDTO, "roundName" | "a" | "b" | "raceTo">): string {
  return `${m.roundName} · ${sideLabel(m.a)} v ${sideLabel(m.b)} · race to ${m.raceTo}`;
}

/** Shown on the board and in the bracket at all: byes settle themselves and the unneeded reset final never happens. */
export function isVisibleMatch(m: Pick<CompMatchDTO, "status">): boolean {
  return m.status !== "bye" && m.status !== "not_needed";
}

/** What a match is doing, in words. */
export function matchState(m: Pick<CompMatchDTO, "status" | "walkover" | "table">): string {
  switch (m.status) {
    case "waiting":
      return "Waiting";
    case "ready":
      return "Ready";
    case "on_table":
      return m.table ? `On ${m.table.name}` : "On a table";
    case "done":
      return m.walkover ? "w/o" : "Played";
    case "bye":
      return "Bye";
    case "not_needed":
      return "Not needed";
  }
}

/** "2–1" once played with frames; "w/o" for a walkover; null otherwise. */
export function scoreText(m: Pick<CompMatchDTO, "status" | "walkover" | "a" | "b">): string | null {
  if (m.status !== "done") return null;
  if (m.walkover) return "w/o";
  if (m.a.frames === null || m.b.frames === null) return null;
  return `${m.a.frames}–${m.b.frames}`;
}

/** Matches being played now, in bracket order. */
export function onTableMatches(comp: Pick<CompDTO, "matches">): CompMatchDTO[] {
  return comp.matches.filter((m) => m.status === "on_table");
}

/** Matches with both players known and not started, in bracket order (earlier rounds first). */
export function readyMatches(comp: Pick<CompDTO, "matches">): CompMatchDTO[] {
  return comp.matches.filter((m) => m.status === "ready");
}

/** Held tables with no match on them: where the next match can go, and what can be released. */
export function freeHolds(comp: Pick<CompDTO, "holds">): CompHoldDTO[] {
  return comp.holds.filter((h) => h.matchId === null);
}

/** Tables that can be held: in use, nobody's bill on them, not held for any comp. In floor order. */
export function holdableTables(floor: Pick<FloorDTO, "tables" | "sessions" | "compHolds">): TableDTO[] {
  const busy = new Set<string>();
  for (const s of floor.sessions) if (s.currentTableId) busy.add(s.currentTableId);
  for (const h of floor.compHolds) busy.add(h.tableId);
  return floor.tables.filter((t) => t.active && !busy.has(t.id)).sort((a, b) => a.sortOrder - b.sortOrder);
}

// ---------------------------------------------------------------------------
// The bracket, read-only
// ---------------------------------------------------------------------------

export interface BracketColumn {
  key: string;
  /** "Quarter-final", "Losers' round 2", "Grand final". */
  name: string;
  matches: CompMatchDTO[];
}

export interface BracketSection {
  bracket: CompMatchDTO["bracket"];
  /** Null for single elimination, which is one bracket. */
  title: string | null;
  columns: BracketColumn[];
}

const BRACKET_ORDER: CompMatchDTO["bracket"][] = ["W", "L", "GF"];
const BRACKET_TITLE: Record<CompMatchDTO["bracket"], string> = { W: "Winners", L: "Losers", GF: "Final" };

/**
 * One column per round, top match first; for double elimination the winners', losers' and final
 * as sections. Byes and an unneeded reset final are left out, and a round left with nothing in it
 * goes too.
 */
export function bracketSections(comp: Pick<CompDTO, "format" | "matches">): BracketSection[] {
  const sections: BracketSection[] = [];
  for (const bracket of BRACKET_ORDER) {
    const rounds = new Map<number, CompMatchDTO[]>();
    for (const m of comp.matches) {
      if (m.bracket !== bracket || !isVisibleMatch(m)) continue;
      const list = rounds.get(m.round);
      if (list) list.push(m);
      else rounds.set(m.round, [m]);
    }
    if (rounds.size === 0) continue;
    const columns = [...rounds.entries()]
      .sort(([a], [b]) => a - b)
      .map(([round, matches]) => {
        const sorted = matches.slice().sort((x, y) => x.slot - y.slot);
        return { key: `${bracket}${round}`, name: sorted[0].roundName, matches: sorted };
      });
    sections.push({ bracket, title: comp.format === "double" ? BRACKET_TITLE[bracket] : null, columns });
  }
  return sections;
}

// ---------------------------------------------------------------------------
// Entering a result
// ---------------------------------------------------------------------------

/** The loser's frames can be 0 up to one short of the race. */
export function clampLoserFrames(raceTo: number, n: number): number {
  return Math.min(Math.max(0, Math.trunc(n)), Math.max(0, raceTo - 1));
}

export type ResultBody = { winner: Side; aFrames?: number; bFrames?: number };

/**
 * What `compResult` / `compChangeResult` is sent. The winner always has exactly `raceTo`; with
 * `loserFrames` null only the winner is sent (frames are both or neither).
 */
export function resultBody(winner: Side, raceTo: number, loserFrames: number | null): ResultBody {
  if (loserFrames === null) return { winner };
  const loser = clampLoserFrames(raceTo, loserFrames);
  return winner === "a" ? { winner, aFrames: raceTo, bFrames: loser } : { winner, aFrames: loser, bFrames: raceTo };
}

/** A played match's result as the result dialog starts from (for Change result). */
export function resultOf(m: Pick<CompMatchDTO, "winner" | "a" | "b">): { winner: Side | null; loserFrames: number | null } {
  if (!m.winner) return { winner: null, loserFrames: null };
  const loser = m.winner === "a" ? m.b : m.a;
  return { winner: m.winner, loserFrames: loser.frames };
}

// ---------------------------------------------------------------------------
// Players, fees and the draw
// ---------------------------------------------------------------------------

export function playersIn(comp: Pick<CompDTO, "players">): CompPlayerDTO[] {
  return comp.players.filter((p) => !p.withdrawn);
}

/** A fee staff can put on a bill now: the comp has a fee and this player hasn't paid, been waived or been charged. */
export function canTakeFee(p: Pick<CompPlayerDTO, "withdrawn" | "fee">): boolean {
  return !p.withdrawn && p.fee === "unpaid";
}

/** A manager can let a player in free while nothing is paid or on a bill. */
export function canWaive(p: Pick<CompPlayerDTO, "withdrawn" | "fee">): boolean {
  return !p.withdrawn && p.fee === "unpaid";
}

/** Names of players in who haven't paid (unpaid or still on an unpaid bill). */
export function unpaidNames(comp: Pick<CompDTO, "players">): string[] {
  return playersIn(comp)
    .filter((p) => p.fee === "unpaid" || p.fee === "on_bill")
    .map((p) => p.name);
}

export type DrawReadiness = { ok: true } | { ok: false; reason: string };

/** Whether there are enough players in to draw, and if not, how many more. */
export function drawReadiness(comp: Pick<CompDTO, "format" | "players">): DrawReadiness {
  const n = playersIn(comp).length;
  const { min, max } = playerLimits(comp.format);
  if (n < min) {
    const more = min - n;
    return { ok: false, reason: `${formatName(comp.format)} needs at least ${min} players. Add ${more} more.` };
  }
  if (n > max) return { ok: false, reason: `${max} players at most. Withdraw ${n - max}.` };
  return { ok: true };
}

/** 409 `fees_unpaid` on Draw: who hasn't paid. Null for any other error. */
export function feesUnpaidNames(e: unknown): string[] | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.code !== "fees_unpaid") return null;
  const names = e.detail?.names;
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}

/** "Sam, Jo and Ali" */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Finish is offered once there's a champion and no match is on a table. */
export function canFinish(comp: Pick<CompDTO, "status" | "winnerName" | "matches">): boolean {
  return comp.status === "running" && comp.winnerName !== null && !comp.matches.some((m) => m.status === "on_table");
}

// ---------------------------------------------------------------------------
// Whether an open confirm still applies. Another iPad can move the comp on while one is open:
// a confirm that no longer applies closes instead of acting on something else.
// ---------------------------------------------------------------------------

export type DrawDialogKind = "unpaid" | "redraw" | "undo";

/** "Draw with fees unpaid?" only before the draw; Redraw and Undo draw only while the draw can change. */
export function drawDialogApplies(kind: DrawDialogKind, comp: Pick<CompDTO, "status" | "matches" | "canRedraw">): boolean {
  if (isOver(comp.status)) return false;
  const drawn = comp.matches.length > 0;
  return kind === "unpaid" ? !drawn : drawn && comp.canRedraw;
}

/** Waive only while that player is in and owes the fee; Withdraw only while they're in. */
export function playerDialogApplies(kind: "waive" | "withdraw", playerId: string, comp: Pick<CompDTO, "status" | "players">): boolean {
  if (isOver(comp.status)) return false;
  const p = comp.players.find((x) => x.id === playerId);
  if (!p || p.withdrawn) return false;
  return kind === "withdraw" || canWaive(p);
}

/**
 * A result dialog stays with the match it was opened for while that match is still in the draw
 * that stands (if it has moved on, the server says so). A redraw or undone draw closes it.
 */
export function matchInDraw(matchId: string, comp: Pick<CompDTO, "status" | "matches">): boolean {
  return comp.status === "running" && comp.matches.some((m) => m.id === matchId);
}

// ---------------------------------------------------------------------------
// Prizes
// ---------------------------------------------------------------------------

export const PRIZE_MIN_CENTS = 5;
export const PRIZE_MAX_CENTS = 1_000_000;

export type PrizeAmountCheck = { ok: true; amountCents: number } | { ok: false; error: string | null };

/** A prize comes out of the drawer: 5c to $10,000, in 5c steps. */
export function checkPrizeAmount(text: string): PrizeAmountCheck {
  if (text.trim() === "") return { ok: false, error: null };
  const cents = parseCents(text);
  if (cents === null) return { ok: false, error: "Type the amount in dollars, like 50.00." };
  if (cents % 5 !== 0) return { ok: false, error: "Cash comes in 5c steps. Check the amount." };
  if (cents < PRIZE_MIN_CENTS) return { ok: false, error: "The amount has to be more than nothing." };
  if (cents > PRIZE_MAX_CENTS) return { ok: false, error: `The most is ${formatCents(PRIZE_MAX_CENTS)}.` };
  return { ok: true, amountCents: cents };
}

/** The first place (from the placings) that has no prize paid yet; 1 when nothing is decided. */
export function nextPrizePlace(comp: Pick<CompDTO, "placings" | "prizes">): number {
  const paid = new Set(comp.prizes.filter((p) => !p.voided).map((p) => `${p.place}:${p.playerId}`));
  for (const pl of comp.placings) {
    if (pl.playerIds.some((id) => !paid.has(`${pl.place}:${id}`))) return pl.place;
  }
  return comp.placings.length > 0 ? comp.placings[comp.placings.length - 1].place + 1 : 1;
}

/** Who finished in `place`, when exactly one player did and they haven't had that prize yet. */
export function suggestedPrizePlayer(comp: Pick<CompDTO, "placings" | "prizes">, place: number): string | null {
  const pl = comp.placings.find((p) => p.place === place);
  const left = (pl?.playerIds ?? []).filter(
    (id) => !comp.prizes.some((p) => !p.voided && p.place === place && p.playerId === id),
  );
  return left.length === 1 ? left[0] : null;
}

// ---------------------------------------------------------------------------
// The set-up form
// ---------------------------------------------------------------------------

export const COMP_NAME_MAX = 60;
export const RACE_MIN = 1;
export const RACE_MAX = 15;
export const FEE_MAX_CENTS = 100_000;
export const PLAYER_NAME_MAX = 30;

export interface CompForm {
  name: string;
  /** "YYYY-MM-DDTHH:mm", the venue's wall time. */
  startsLocal: string;
  format: CompFormat;
  raceTo: number;
  finalRaceTo: number;
  gfReset: boolean;
  fee: string;
  listed: boolean;
}

/** A new comp: tonight at 7pm, single elimination, race to 2, final race to 3, listed. */
export function newCompForm(nowIso: string, timeZone: string): CompForm {
  const day = isoToLocalInput(nowIso, timeZone).slice(0, 10);
  return {
    name: "",
    startsLocal: `${day}T19:00`,
    format: "single",
    raceTo: 2,
    finalRaceTo: 3,
    gfReset: true,
    fee: "",
    listed: true,
  };
}

export function compFormFrom(comp: CompDTO, timeZone: string): CompForm {
  return {
    name: comp.name,
    startsLocal: isoToLocalInput(comp.startsAt, timeZone),
    format: comp.format,
    raceTo: comp.raceTo,
    finalRaceTo: comp.finalRaceTo,
    gfReset: comp.gfReset,
    fee: comp.entryFeeCents > 0 ? centsToField(comp.entryFeeCents) : "",
    listed: comp.listed,
  };
}

export function clampRace(n: number): number {
  return Math.min(RACE_MAX, Math.max(RACE_MIN, Math.trunc(n)));
}

export type CompFormCheck = { ok: true; input: CompDetailsInput } | { ok: false; error: string | null };

/** Checks the form the way the server will. A blank fee is a free comp. */
export function checkCompForm(f: CompForm, timeZone: string, nearIso?: string): CompFormCheck {
  const name = f.name.trim().replace(/\s+/g, " ");
  if (name === "") return { ok: false, error: null };
  if (name.length > COMP_NAME_MAX) return { ok: false, error: `Keep the name to ${COMP_NAME_MAX} characters.` };
  const startsAt = localInputToIso(f.startsLocal, timeZone, nearIso);
  if (!startsAt) return { ok: false, error: "Pick the date and time it starts." };
  if (f.raceTo !== clampRace(f.raceTo) || f.finalRaceTo !== clampRace(f.finalRaceTo)) {
    return { ok: false, error: `Races are ${RACE_MIN} to ${RACE_MAX} frames.` };
  }
  let entryFeeCents = 0;
  if (f.fee.trim() !== "") {
    const cents = parseCents(f.fee);
    if (cents === null) return { ok: false, error: "Type the entry fee in dollars, like 10.00." };
    if (cents > FEE_MAX_CENTS) return { ok: false, error: `The most is ${formatCents(FEE_MAX_CENTS)}.` };
    entryFeeCents = cents;
  }
  return {
    ok: true,
    input: {
      name,
      startsAt,
      format: f.format,
      raceTo: f.raceTo,
      finalRaceTo: f.finalRaceTo,
      gfReset: f.format === "double" ? f.gfReset : false,
      entryFeeCents,
      listed: f.listed,
    },
  };
}

/**
 * What an edit changes: only the fields that differ. Once drawn only name, start, listed and the
 * races may change (`api.compUpdate`).
 */
export function compChanges(comp: CompDTO, input: CompDetailsInput, drawn: boolean): Partial<CompDetailsInput> {
  const out: Partial<CompDetailsInput> = {};
  if (input.name !== comp.name) out.name = input.name;
  if (Date.parse(input.startsAt) !== Date.parse(comp.startsAt)) out.startsAt = input.startsAt;
  if (input.listed !== comp.listed) out.listed = input.listed;
  if (input.raceTo !== comp.raceTo) out.raceTo = input.raceTo;
  if (input.finalRaceTo !== comp.finalRaceTo) out.finalRaceTo = input.finalRaceTo;
  if (!drawn) {
    if (input.format !== comp.format) out.format = input.format;
    // Switching to double always says whether the final has a reset, whatever was stored for single.
    if (input.format === "double" && (input.gfReset !== comp.gfReset || out.format !== undefined)) out.gfReset = input.gfReset;
    if (input.entryFeeCents !== comp.entryFeeCents) out.entryFeeCents = input.entryFeeCents;
  }
  return out;
}

/** A player's display name: 1–30 characters once trimmed. */
export function checkPlayerName(text: string): { ok: true; name: string } | { ok: false; error: string | null } {
  const name = text.trim().replace(/\s+/g, " ");
  if (name === "") return { ok: false, error: null };
  if (name.length > PLAYER_NAME_MAX) return { ok: false, error: `Keep it to ${PLAYER_NAME_MAX} characters.` };
  return { ok: true, name };
}
