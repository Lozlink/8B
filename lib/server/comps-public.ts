import "server-only";
import type { PublicCompDTO, PublicCompMatchDTO, PublicCompsDTO, PublicCompSummaryDTO } from "@/lib/domain/types";
import { champion } from "@/lib/comps";
import { COMP_LIST, compRow, loadDraw, loadPlayers, matchDTOs, placingsDTO, summaryOf, winnerNames, type CompListRow } from "./comps";
import { db } from "./db";
import { notFound } from "./errors";

/*
 * What the public site may know about comps (docs/BATCH4-SPEC.md, "Public pages"): listed comps
 * that aren't cancelled, display names only. No fees, holds, prizes, staff or ids other than the
 * comp's own. Read by /api/public/comps and the public pages, with no sign-in.
 */

/** Finished comps on the /comps page. */
const RESULTS = 5;
/** More than any venue runs at once; it keeps the query bounded. */
const UPCOMING_MAX = 50;
/** A scheduled comp stays under "Coming up" until this long after its start. */
const SCHEDULED_GRACE_HOURS = 12;

const notListed = () => notFound("That comp isn't listed.");

type PublicStatus = PublicCompSummaryDTO["status"];
const isPublicStatus = (s: string): s is PublicStatus => s === "scheduled" || s === "running" || s === "finished";

function publicSummary(c: CompListRow, winnerName: string | null): PublicCompSummaryDTO {
  const s = summaryOf(c, winnerName);
  if (!isPublicStatus(s.status)) throw notListed();
  return {
    id: s.id,
    name: s.name,
    startsAt: s.startsAt,
    format: s.format,
    entryFeeCents: s.entryFeeCents,
    status: s.status,
    playerCount: s.playerCount,
    winnerName: s.winnerName,
  };
}

/**
 * Coming up: running comps, and scheduled ones that start no more than 12 hours ago (a comp that
 * was never drawn or cancelled drops off rather than sitting there with a past date; its page
 * still opens by link), soonest first. Results: the last 5 finished, newest first.
 */
export async function listPublicComps(): Promise<PublicCompsDTO> {
  const q = db();
  const [upcoming, results] = await Promise.all([
    q<CompListRow[]>`
      ${COMP_LIST(q)}
      where c.listed
        and (c.status = 'running' or (c.status = 'scheduled' and c.starts_at > now() - ${`${SCHEDULED_GRACE_HOURS} hours`}::interval))
      order by c.starts_at, c.created_at
      limit ${UPCOMING_MAX}`,
    q<CompListRow[]>`${COMP_LIST(q)} where c.listed and c.status = 'finished' order by c.starts_at desc, c.created_at desc limit ${RESULTS}`,
  ]);
  const winners = await winnerNames(q, [...upcoming, ...results]);
  return {
    upcoming: upcoming.map((c) => publicSummary(c, winners.get(c.id) ?? null)),
    results: results.map((c) => publicSummary(c, winners.get(c.id) ?? null)),
  };
}

/** One listed comp with its bracket. Throws `notFound` for an unknown, unlisted or cancelled comp. */
export async function getPublicComp(id: string): Promise<PublicCompDTO> {
  const q = db();
  const c = await compRow(q, id);
  if (!c || !c.listed || c.status === "cancelled") throw notListed();
  const [players, draw] = await Promise.all([loadPlayers(q, c.id), loadDraw(q, c)]);
  const names = new Map(players.map((p) => [p.id, p.display_name]));

  const matches: PublicCompMatchDTO[] = [];
  if (draw) {
    for (const m of matchDTOs(c, draw, names)) {
      // Byes and the reset final that wasn't needed are never shown as matches.
      if (m.status === "bye" || m.status === "not_needed") continue;
      matches.push({
        code: m.code,
        bracket: m.bracket,
        round: m.round,
        slot: m.slot,
        roundName: m.roundName,
        status: m.status,
        raceTo: m.raceTo,
        a: { name: m.a.name, from: m.a.from, frames: m.a.frames },
        b: { name: m.b.name, from: m.b.from, frames: m.b.frames },
        winner: m.winner,
        walkover: m.walkover,
        tableName: m.status === "on_table" ? (m.table?.name ?? null) : null,
      });
    }
  }

  // Players who are in: in seed order once drawn, else in the order they entered.
  const inNow = players.filter((p) => p.status === "entered");
  if (draw) inNow.sort((x, y) => (x.seed ?? Number.MAX_SAFE_INTEGER) - (y.seed ?? Number.MAX_SAFE_INTEGER));

  const champ = draw ? champion(draw.bracket, draw.states) : null;
  return {
    ...publicSummary(c, champ ? (names.get(champ) ?? null) : null),
    serverNow: new Date().toISOString(),
    raceTo: c.race_to,
    finalRaceTo: c.final_race_to,
    players: inNow.map((p) => p.display_name),
    matches,
    placings: placingsDTO(draw, names).map((p) => ({ place: p.place, names: p.names })),
  };
}
