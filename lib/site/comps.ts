import type { CompFormat } from "@/lib/comps/types";
import type { PublicCompDTO, PublicCompMatchDTO, PublicCompSideDTO, PublicCompSummaryDTO } from "@/lib/domain/types";
import { offsetMs } from "@/lib/pricing/tz";
import { compCopy, formatTime, site } from "./content";

/*
 * Pure helpers for the comps pages (app/site/comps/**, components/site/comps/**): days and times in
 * the venue's time zone, the bracket grouped into sections and rounds, and the search-engine data.
 * No I/O and no clock: "now" is always handed in, so the server and the phone render the same text.
 */

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/** A comp's page, as the address on the public host (links go through SiteLink). */
export const compPath = (id: string): string => `/comps/${encodeURIComponent(id)}`;

/** Comp ids are uuids: anything else can't be a comp, so it isn't looked up. */
export const isCompId = (s: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// ---------------------------------------------------------------------------
// Days and times
// ---------------------------------------------------------------------------

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

interface Wall {
  year: number;
  /** 0–11 */
  month: number;
  day: number;
  /** 0 = Sunday */
  weekday: number;
  hour: number;
  minute: number;
  second: number;
  /** Minutes ahead of UTC (+660 in summer in Sydney). */
  offsetMinutes: number;
}

/** The clock on the venue's wall at that moment. */
function wall(iso: string, timeZone: string): Wall {
  const utc = Date.parse(iso);
  if (!Number.isFinite(utc)) throw new RangeError(`Not a date: ${iso}`);
  const off = offsetMs(timeZone, utc);
  const d = new Date(utc + off);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    offsetMinutes: Math.round(off / 60_000),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * "Friday 12 December", or "Fri 12 Dec" when `short`. The year is added ("Friday 9 January 2027")
 * when `now` is given and falls in another year.
 */
export function compDay(iso: string, opts: { short?: boolean; now?: string } = {}, timeZone = site.timeZone): string {
  const w = wall(iso, timeZone);
  const weekday = WEEKDAYS[w.weekday];
  const month = MONTHS[w.month];
  const text = opts.short ? `${weekday.slice(0, 3)} ${w.day} ${month.slice(0, 3)}` : `${weekday} ${w.day} ${month}`;
  return opts.now !== undefined && wall(opts.now, timeZone).year !== w.year ? `${text} ${w.year}` : text;
}

/** "7 pm", "7:30 pm", "midday", "midnight": the same style as the opening hours. */
export function compTime(iso: string, timeZone = site.timeZone): string {
  const w = wall(iso, timeZone);
  return formatTime(`${pad(w.hour)}:${pad(w.minute)}`);
}

/** "Friday 12 December, 7 pm". */
export function compWhen(iso: string, now: string, timeZone = site.timeZone): string {
  return `${compDay(iso, { now }, timeZone)}, ${compTime(iso, timeZone)}`;
}

/** "2026-12-12T19:00:00+11:00": the venue's own clock with its offset, as search engines prefer. */
export function localIso(iso: string, timeZone = site.timeZone): string {
  const w = wall(iso, timeZone);
  const sign = w.offsetMinutes < 0 ? "-" : "+";
  const off = Math.abs(w.offsetMinutes);
  return `${w.year}-${pad(w.month + 1)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}${sign}${pad(Math.floor(off / 60))}:${pad(off % 60)}`;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export const formatLabel = (format: CompFormat): string => compCopy.formats[format];

/** "$10", "$12.50". */
export function dollars(cents: number): string {
  const c = Math.max(0, Math.round(cents));
  return c % 100 === 0 ? `$${(c / 100).toLocaleString("en-AU")}` : `$${(c / 100).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "Free entry", "$10 entry". */
export const entryLabel = (cents: number): string => (cents > 0 ? compCopy.entry(dollars(cents)) : compCopy.freeEntry);

/** 1st, 2nd, 3rd, 4th … 11th, 12th, 13th … 21st. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** "Sam", "Sam and Jo", "Sam, Jo and Max". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What one side of a match shows: the player, else where they'll come from. */
export function sideText(side: PublicCompSideDTO): { text: string; known: boolean } {
  if (side.name) return { text: side.name, known: true };
  return { text: side.from ?? compCopy.unknownSide, known: false };
}

/** Places worth putting at the top of a finished comp: the winner, then everyone down to 4th. */
export function topPlacings(placings: PublicCompDTO["placings"]): { winner: string[]; rest: { place: number; names: string[] }[] } {
  const sorted = [...placings].filter((p) => p.names.length > 0).sort((a, b) => a.place - b.place);
  const first = sorted.find((p) => p.place === 1);
  return {
    winner: first ? first.names : [],
    rest: sorted.filter((p) => p.place > 1 && p.place <= 4),
  };
}

// ---------------------------------------------------------------------------
// The bracket
// ---------------------------------------------------------------------------

export type BracketPart = PublicCompMatchDTO["bracket"];

export interface BracketRound {
  bracket: BracketPart;
  round: number;
  /** From the server ("Semi-final", "Losers' round 2"…). */
  name: string;
  raceTo: number;
  /** How many matches the round has in a full bracket (byes included), for lining rounds up. */
  slots: number;
  /** In slot order. Byes aren't sent, so a round can have fewer than `slots`. */
  matches: PublicCompMatchDTO[];
}

export interface BracketSection {
  bracket: BracketPart;
  /** Grid rows the section is laid out on (its biggest round's `slots`). */
  rows: number;
  rounds: BracketRound[];
}

const PART_ORDER: readonly BracketPart[] = ["W", "L", "GF"];

/**
 * Matches in a full bracket of 2^k players, where k is the number of winners' rounds: halving each
 * winners' round; the losers' bracket starts at a quarter of the field and halves every second
 * round; the grand final (and its reset) is one match.
 */
function fullSlots(part: BracketPart, round: number, k: number): number {
  if (part === "GF") return 1;
  const exp = part === "W" ? k - round : k - 1 - Math.ceil(round / 2);
  return 2 ** Math.max(0, exp);
}

/** The draw as the page shows it: winners', then losers', then the grand final; rounds in order. */
export function groupBracket(matches: readonly PublicCompMatchDTO[]): BracketSection[] {
  const k = Math.max(0, ...matches.filter((m) => m.bracket === "W").map((m) => m.round));
  const sections: BracketSection[] = [];
  for (const part of PART_ORDER) {
    const inPart = matches.filter((m) => m.bracket === part);
    if (inPart.length === 0) continue;
    const byRound = new Map<number, PublicCompMatchDTO[]>();
    for (const m of inPart) {
      const list = byRound.get(m.round);
      if (list) list.push(m);
      else byRound.set(m.round, [m]);
    }
    const rounds: BracketRound[] = [...byRound.entries()]
      .sort(([a], [b]) => a - b)
      .map(([round, list]) => {
        const sorted = [...list].sort((a, b) => a.slot - b.slot);
        return {
          bracket: part,
          round,
          name: sorted[0].roundName,
          raceTo: sorted[0].raceTo,
          slots: Math.max(fullSlots(part, round, k), ...sorted.map((m) => m.slot)),
          matches: sorted,
        };
      });
    sections.push({ bracket: part, rows: Math.max(...rounds.map((r) => r.slots)), rounds });
  }
  return sections;
}

/**
 * Where a match sits on its section's grid (wide screens), so each match lines up between the two
 * that feed it: 1-based start row and how many rows it spans.
 */
export function gridPlacement(slot: number, slots: number, rows: number): { start: number; span: number } {
  const span = Math.max(1, Math.floor(rows / Math.max(1, slots)));
  return { start: (Math.max(1, slot) - 1) * span + 1, span };
}

/**
 * The round to show first on a phone: the first with a match being played or ready to play, else
 * the first still waiting on results, else the first round (it's all over: the winner is shown above
 * the draw, and the next round peeking in from the side says there's more to swipe to).
 */
export function currentRoundIndex(rounds: readonly BracketRound[]): number {
  const live = rounds.findIndex((r) => r.matches.some((m) => m.status === "on_table" || m.status === "ready"));
  if (live !== -1) return live;
  const waiting = rounds.findIndex((r) => r.matches.some((m) => m.status === "waiting"));
  return waiting !== -1 ? waiting : 0;
}

/** Matches on a table right now, by table (Table 2 before Table 10). */
export function matchesOnTables(matches: readonly PublicCompMatchDTO[]): (PublicCompMatchDTO & { tableName: string })[] {
  return matches
    .filter((m): m is PublicCompMatchDTO & { tableName: string } => m.status === "on_table" && m.tableName !== null)
    .sort((a, b) => a.tableName.localeCompare(b.tableName, "en-AU", { numeric: true }));
}

// ---------------------------------------------------------------------------
// Refreshing the page
// ---------------------------------------------------------------------------

export const REFRESH_MS = 20_000;
/** A comp that hasn't been drawn yet starts refreshing this long before it's due, for the draw. */
export const REFRESH_BEFORE_START_MS = 60 * 60_000;

/** The longest delay setTimeout can hold (2^31 − 1 ms, about 24.8 days); a longer one fires at once. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * How long until a comp's page should be refreshing, given the time now on the server's clock (ms):
 *   0    — now: it's running, or it hasn't been drawn and starts within the hour (or already has)
 *   null — never: it's finished
 *   else — the wait until an hour before it starts, capped at MAX_TIMEOUT_MS (wait again after that)
 */
export function msUntilRefresh(comp: Pick<PublicCompDTO, "status" | "startsAt">, serverNowMs: number): number | null {
  if (comp.status === "running") return 0;
  if (comp.status !== "scheduled") return null;
  const wait = Date.parse(comp.startsAt) - REFRESH_BEFORE_START_MS - serverNowMs;
  // A start time that can't be read: refresh rather than wait forever.
  if (!Number.isFinite(wait)) return 0;
  return Math.min(MAX_TIMEOUT_MS, Math.max(0, wait));
}

/** Running: yes. Not drawn yet: from an hour before the start. Finished: no. As of the answer's own `serverNow`. */
export function shouldRefresh(comp: Pick<PublicCompDTO, "status" | "startsAt" | "serverNow">): boolean {
  return msUntilRefresh(comp, Date.parse(comp.serverNow)) === 0;
}

// ---------------------------------------------------------------------------
// Search engines
// ---------------------------------------------------------------------------

/** One line for a comp's meta description and its search-engine data. Facts only. */
export function compDescription(comp: PublicCompSummaryDTO, now: string): string {
  const parts = [
    `${formatLabel(comp.format)} pool comp at ${site.name}, ${site.address.suburb}.`,
    `${compWhen(comp.startsAt, now)}.`,
    comp.status === "finished" && comp.winnerName ? `Won by ${comp.winnerName}.` : `${entryLabel(comp.entryFeeCents)}.`,
  ];
  return parts.join(" ");
}

/** schema.org Event for one comp. Built only from the comp and lib/site/content.ts. */
export function compEvent(comp: PublicCompSummaryDTO, now: string): Record<string, unknown> {
  const url = `${site.url}${compPath(comp.id)}`;
  const event: Record<string, unknown> = {
    "@type": "Event",
    "@id": `${url}#event`,
    name: comp.name,
    url,
    description: compDescription(comp, now),
    startDate: localIso(comp.startsAt),
    eventStatus: "https://schema.org/EventScheduled",
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    location: {
      "@type": "Place",
      name: site.name,
      address: {
        "@type": "PostalAddress",
        streetAddress: site.address.unitAndStreet,
        addressLocality: site.address.suburb,
        addressRegion: site.address.state,
        postalCode: site.address.postcode,
        addressCountry: site.address.country,
      },
      geo: { "@type": "GeoCoordinates", latitude: site.geo.latitude, longitude: site.geo.longitude },
    },
    offers: {
      "@type": "Offer",
      price: (Math.max(0, comp.entryFeeCents) / 100).toFixed(2),
      priceCurrency: "AUD",
      url,
      // Entries are taken at the counter, until the draw.
      ...(comp.status === "scheduled" ? { availability: "https://schema.org/InStoreOnly" } : {}),
    },
    organizer: { "@type": "Organization", name: site.name, url: `${site.url}/` },
  };
  if (site.photos?.length) event.image = site.photos.slice(0, 3).map((p) => `${site.url}${p.src}`);
  return event;
}

/** The script body for a page's comps: one Event each. */
export function compsJsonLd(comps: readonly PublicCompSummaryDTO[], now: string): { "@context": string; "@graph": Record<string, unknown>[] } {
  return { "@context": "https://schema.org", "@graph": comps.map((c) => compEvent(c, now)) };
}

/** JSON for a <script> tag: "<" is escaped so no value can close the tag early. */
export const scriptJson = (data: unknown): string => JSON.stringify(data).replace(/</g, "\\u003c");
