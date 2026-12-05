import { describe, expect, it } from "vitest";
import type { PublicCompDTO, PublicCompMatchDTO, PublicCompSummaryDTO } from "@/lib/domain/types";
import {
  MAX_TIMEOUT_MS,
  REFRESH_BEFORE_START_MS,
  compDay,
  compDescription,
  compEvent,
  compPath,
  compTime,
  compWhen,
  compsJsonLd,
  currentRoundIndex,
  dollars,
  entryLabel,
  formatLabel,
  gridPlacement,
  groupBracket,
  isCompId,
  joinNames,
  localIso,
  matchesOnTables,
  msUntilRefresh,
  ordinal,
  scriptJson,
  shouldRefresh,
  sideText,
  topPlacings,
} from "./comps";
import { site } from "./content";

// Saturday 12 December 2026, 7 pm in Sydney (daylight saving: UTC+11).
const SAT_7PM = "2026-12-12T08:00:00.000Z";
// Friday 5 June 2026, 7:30 pm in Sydney (standard time: UTC+10).
const FRI_730PM = "2026-06-05T09:30:00.000Z";
const NOW = "2026-12-04T02:00:00.000Z";

const ID = "0b9f6c1e-2d3a-4c5b-8e7f-123456789abc";

const summary = (over: Partial<PublicCompSummaryDTO> = {}): PublicCompSummaryDTO => ({
  id: ID,
  name: "Saturday Knockout",
  startsAt: SAT_7PM,
  format: "single",
  entryFeeCents: 1000,
  status: "scheduled",
  playerCount: 0,
  winnerName: null,
  ...over,
});

let seq = 0;
const match = (bracket: PublicCompMatchDTO["bracket"], round: number, slot: number, over: Partial<PublicCompMatchDTO> = {}): PublicCompMatchDTO => ({
  code: `${bracket}${round}-${slot}`,
  bracket,
  round,
  slot,
  roundName: `${bracket} round ${round}`,
  status: "waiting",
  raceTo: 2,
  a: { name: `P${++seq}`, from: null, frames: null },
  b: { name: `P${++seq}`, from: null, frames: null },
  winner: null,
  walkover: false,
  tableName: null,
  ...over,
});

describe("days and times in the venue's time zone", () => {
  it("reads a summer evening in Sydney", () => {
    expect(compDay(SAT_7PM)).toBe("Saturday 12 December");
    expect(compDay(SAT_7PM, { short: true })).toBe("Sat 12 Dec");
    expect(compTime(SAT_7PM)).toBe("7 pm");
    expect(compWhen(SAT_7PM, NOW)).toBe("Saturday 12 December, 7 pm");
  });

  it("reads a winter evening, with minutes", () => {
    expect(compWhen(FRI_730PM, "2026-06-01T00:00:00Z")).toBe("Friday 5 June, 7:30 pm");
  });

  it("uses the venue's day, not UTC's, after midnight", () => {
    // 13:30 UTC on the 12th is 12:30 am on Sunday the 13th in Sydney.
    expect(compWhen("2026-12-12T13:30:00Z", NOW)).toBe("Sunday 13 December, 12:30 am");
  });

  it("says midday the way the opening hours do", () => {
    expect(compTime("2026-12-12T01:00:00Z")).toBe("midday");
  });

  it("adds the year only when it isn't this year", () => {
    expect(compWhen("2027-01-09T08:00:00Z", NOW)).toBe("Saturday 9 January 2027, 7 pm");
    expect(compDay("2025-11-29T08:00:00Z", { short: true, now: NOW })).toBe("Sat 29 Nov 2025");
    expect(compDay(SAT_7PM, { short: true, now: NOW })).toBe("Sat 12 Dec");
  });

  it("gives search engines the venue's clock with its offset", () => {
    expect(localIso(SAT_7PM)).toBe("2026-12-12T19:00:00+11:00");
    expect(localIso(FRI_730PM)).toBe("2026-06-05T19:30:00+10:00");
  });

  it("refuses something that isn't a date", () => {
    expect(() => compDay("not a date")).toThrow(RangeError);
  });
});

describe("labels", () => {
  it("says the format in words", () => {
    expect(formatLabel("single")).toBe("Single elimination");
    expect(formatLabel("double")).toBe("Double elimination");
  });

  it("prices entry, or says it's free", () => {
    expect(entryLabel(0)).toBe("Free entry");
    expect(entryLabel(1000)).toBe("$10 entry");
    expect(entryLabel(1250)).toBe("$12.50 entry");
    expect(dollars(100000)).toBe("$1,000");
  });

  it("writes ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "101st",
      "111th",
      "112th",
    ]);
  });

  it("joins names", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["Sam"])).toBe("Sam");
    expect(joinNames(["Sam", "Jo"])).toBe("Sam and Jo");
    expect(joinNames(["Sam", "Jo", "Max"])).toBe("Sam, Jo and Max");
  });

  it("shows a player, else where they come from", () => {
    expect(sideText({ name: "Sam", from: null, frames: 2 })).toEqual({ text: "Sam", known: true });
    expect(sideText({ name: null, from: "Winner of W1-3", frames: null })).toEqual({ text: "Winner of W1-3", known: false });
    expect(sideText({ name: null, from: null, frames: null })).toEqual({ text: "To be decided", known: false });
  });

  it("puts the winner, then places down to 4th, at the top", () => {
    const placings: PublicCompDTO["placings"] = [
      { place: 5, names: ["E", "F", "G", "H"] },
      { place: 3, names: ["C", "D"] },
      { place: 1, names: ["A"] },
      { place: 2, names: ["B"] },
    ];
    expect(topPlacings(placings)).toEqual({
      winner: ["A"],
      rest: [
        { place: 2, names: ["B"] },
        { place: 3, names: ["C", "D"] },
      ],
    });
    expect(topPlacings([])).toEqual({ winner: [], rest: [] });
  });
});

describe("addresses", () => {
  it("knows a comp id when it sees one", () => {
    expect(isCompId(ID)).toBe(true);
    expect(isCompId(ID.toUpperCase())).toBe(true);
    expect(isCompId("123")).toBe(false);
    expect(isCompId(`${ID}x`)).toBe(false);
    expect(isCompId("../admin")).toBe(false);
  });

  it("links to a comp's page", () => {
    expect(compPath(ID)).toBe(`/comps/${ID}`);
  });
});

describe("grouping the bracket", () => {
  it("single elimination with byes: rounds in order, lined up on a full bracket", () => {
    // 5 players, a bracket of 8: three of round 1's four matches are byes and aren't sent.
    const ms = [match("W", 3, 1), match("W", 2, 2), match("W", 1, 2), match("W", 2, 1)];
    const [w, ...others] = groupBracket(ms);
    expect(others).toHaveLength(0);
    expect(w.bracket).toBe("W");
    expect(w.rows).toBe(4);
    expect(w.rounds.map((r) => [r.round, r.slots, r.matches.map((m) => m.slot)])).toEqual([
      [1, 4, [2]],
      [2, 2, [1, 2]],
      [3, 1, [1]],
    ]);
    expect(gridPlacement(2, 4, 4)).toEqual({ start: 2, span: 1 });
    expect(gridPlacement(1, 2, 4)).toEqual({ start: 1, span: 2 });
    expect(gridPlacement(2, 2, 4)).toEqual({ start: 3, span: 2 });
    expect(gridPlacement(1, 1, 4)).toEqual({ start: 1, span: 4 });
  });

  it("double elimination: winners', losers', then the grand final", () => {
    // 8 players: 3 winners' rounds, 4 losers' rounds, the final and its reset.
    const ms = [
      match("GF", 2, 1),
      match("L", 4, 1),
      match("GF", 1, 1),
      ...[1, 2].flatMap((slot) => [match("L", 1, slot), match("L", 2, slot)]),
      match("L", 3, 1),
      ...[1, 2, 3, 4].map((slot) => match("W", 1, slot)),
      match("W", 2, 1),
      match("W", 2, 2),
      match("W", 3, 1),
    ];
    const sections = groupBracket(ms);
    expect(sections.map((s) => s.bracket)).toEqual(["W", "L", "GF"]);
    const [w, l, gf] = sections;
    expect(w.rows).toBe(4);
    expect(l.rows).toBe(2);
    expect(l.rounds.map((r) => r.slots)).toEqual([2, 2, 1, 1]);
    expect(gf.rows).toBe(1);
    expect(gf.rounds.map((r) => r.round)).toEqual([1, 2]);
  });

  it("takes each round's name and race from its matches", () => {
    const [w] = groupBracket([match("W", 2, 1, { roundName: "Final", raceTo: 3 }), match("W", 1, 1, { roundName: "Semi-final" }), match("W", 1, 2, { roundName: "Semi-final" })]);
    expect(w.rounds.map((r) => [r.name, r.raceTo])).toEqual([
      ["Semi-final", 2],
      ["Final", 3],
    ]);
  });

  it("never lines a match up off its section's grid when the data has more slots than expected", () => {
    const [w] = groupBracket([match("W", 1, 1), match("W", 1, 6)]);
    expect(w.rows).toBe(6);
    expect(gridPlacement(6, w.rounds[0].slots, w.rows)).toEqual({ start: 6, span: 1 });
  });

  it("has nothing to group before the draw", () => {
    expect(groupBracket([])).toEqual([]);
  });
});

describe("the round a phone opens on", () => {
  const rounds = (statuses: PublicCompMatchDTO["status"][][]) =>
    groupBracket(statuses.flatMap((list, r) => list.map((status, s) => match("W", r + 1, s + 1, { status }))))[0].rounds;

  it("is the first round with a match on or ready to go", () => {
    expect(currentRoundIndex(rounds([["done", "done"], ["ready"], ["waiting"]]))).toBe(1);
    expect(currentRoundIndex(rounds([["done", "on_table"], ["ready"], ["waiting"]]))).toBe(0);
  });

  it("else the first still waiting", () => {
    expect(currentRoundIndex(rounds([["done", "done"], ["waiting"]]))).toBe(1);
  });

  it("else the first, once it's all over", () => {
    expect(currentRoundIndex(rounds([["done", "done"], ["done"]]))).toBe(0);
    expect(currentRoundIndex([])).toBe(0);
  });
});

describe("matches on the tables", () => {
  it("lists only matches being played, by table", () => {
    const ms = [
      match("W", 1, 1, { status: "on_table", tableName: "Table 10" }),
      match("W", 1, 2, { status: "ready" }),
      match("W", 1, 3, { status: "on_table", tableName: "Table 2" }),
      match("W", 1, 4, { status: "done", tableName: null }),
    ];
    expect(matchesOnTables(ms).map((m) => m.tableName)).toEqual(["Table 2", "Table 10"]);
  });
});

describe("refreshing", () => {
  const at = (status: PublicCompDTO["status"], startsInMs: number) => ({
    status,
    serverNow: NOW,
    startsAt: new Date(Date.parse(NOW) + startsInMs).toISOString(),
  });

  it("refreshes while running", () => {
    expect(shouldRefresh(at("running", -3_600_000))).toBe(true);
  });

  it("refreshes a comp that hasn't been drawn from an hour before it starts", () => {
    expect(shouldRefresh(at("scheduled", REFRESH_BEFORE_START_MS + 60_000))).toBe(false);
    expect(shouldRefresh(at("scheduled", REFRESH_BEFORE_START_MS))).toBe(true);
    expect(shouldRefresh(at("scheduled", -600_000))).toBe(true);
  });

  it("stops once it's finished", () => {
    expect(shouldRefresh(at("finished", -7_200_000))).toBe(false);
  });
});

describe("how long until a page left open starts refreshing", () => {
  const NOW_MS = Date.parse(NOW);
  const comp = (status: PublicCompDTO["status"], startsInMs: number) => ({
    status,
    startsAt: new Date(NOW_MS + startsInMs).toISOString(),
  });
  const HOUR = 3_600_000;

  it("waits until an hour before a comp that hasn't been drawn", () => {
    // Opened at 5 pm for a 7 pm start: refreshing starts at 6 pm.
    expect(msUntilRefresh(comp("scheduled", 2 * HOUR), NOW_MS)).toBe(HOUR);
    expect(msUntilRefresh(comp("scheduled", REFRESH_BEFORE_START_MS + 1), NOW_MS)).toBe(1);
  });

  it("is now inside the hour before the start, and after it", () => {
    expect(msUntilRefresh(comp("scheduled", REFRESH_BEFORE_START_MS), NOW_MS)).toBe(0);
    expect(msUntilRefresh(comp("scheduled", 30 * 60_000), NOW_MS)).toBe(0);
    expect(msUntilRefresh(comp("scheduled", -HOUR), NOW_MS)).toBe(0);
  });

  it("counts from the clock it's given, so a later check waits less", () => {
    const c = comp("scheduled", 3 * HOUR);
    expect(msUntilRefresh(c, NOW_MS)).toBe(2 * HOUR);
    expect(msUntilRefresh(c, NOW_MS + 90 * 60_000)).toBe(30 * 60_000);
    expect(msUntilRefresh(c, NOW_MS + 2 * HOUR)).toBe(0);
  });

  it("is now while running, and never once finished", () => {
    expect(msUntilRefresh(comp("running", -HOUR), NOW_MS)).toBe(0);
    expect(msUntilRefresh(comp("finished", -HOUR), NOW_MS)).toBeNull();
  });

  it("never asks setTimeout for more than it can hold", () => {
    expect(msUntilRefresh(comp("scheduled", 60 * 24 * HOUR), NOW_MS)).toBe(MAX_TIMEOUT_MS);
  });

  it("refreshes rather than waits forever on a start time it can't read", () => {
    expect(msUntilRefresh({ status: "scheduled", startsAt: "not a date" }, NOW_MS)).toBe(0);
  });
});

describe("search-engine data", () => {
  it("describes a comp from its facts", () => {
    expect(compDescription(summary(), NOW)).toBe(
      "Single elimination pool comp at 8 Ball Lounge, Fairfield. Saturday 12 December, 7 pm. $10 entry.",
    );
    expect(compDescription(summary({ status: "finished", winnerName: "Sam", format: "double" }), NOW)).toBe(
      "Double elimination pool comp at 8 Ball Lounge, Fairfield. Saturday 12 December, 7 pm. Won by Sam.",
    );
  });

  it("builds an Event at the venue, priced in AUD", () => {
    const e = compEvent(summary(), NOW);
    expect(e["@type"]).toBe("Event");
    expect(e.name).toBe("Saturday Knockout");
    expect(e.url).toBe(`${site.url}/comps/${ID}`);
    expect(e.startDate).toBe("2026-12-12T19:00:00+11:00");
    expect(e.eventStatus).toBe("https://schema.org/EventScheduled");
    expect(e.eventAttendanceMode).toBe("https://schema.org/OfflineEventAttendanceMode");
    expect(e.location).toMatchObject({
      "@type": "Place",
      name: site.name,
      address: { streetAddress: site.address.unitAndStreet, addressLocality: site.address.suburb, postalCode: site.address.postcode },
    });
    expect(e.offers).toEqual({
      "@type": "Offer",
      price: "10.00",
      priceCurrency: "AUD",
      url: `${site.url}/comps/${ID}`,
      availability: "https://schema.org/InStoreOnly",
    });
    expect(e.organizer).toEqual({ "@type": "Organization", name: site.name, url: `${site.url}/` });
    expect(e).not.toHaveProperty("endDate");
  });

  it("prices a free comp at 0 and leaves availability off once it's drawn", () => {
    const e = compEvent(summary({ entryFeeCents: 0, status: "running" }), NOW);
    expect(e.offers).toEqual({ "@type": "Offer", price: "0.00", priceCurrency: "AUD", url: `${site.url}/comps/${ID}` });
  });

  it("puts every comp in one graph", () => {
    const data = compsJsonLd([summary(), summary({ id: "1b9f6c1e-2d3a-4c5b-8e7f-123456789abc" })], NOW);
    expect(data["@context"]).toBe("https://schema.org");
    expect(data["@graph"]).toHaveLength(2);
  });

  it("can't be closed early by a comp's name", () => {
    const json = scriptJson(compsJsonLd([summary({ name: "</script><script>alert(1)</script>" })], NOW));
    expect(json).not.toContain("</script>");
    expect(JSON.parse(json)["@graph"][0].name).toBe("</script><script>alert(1)</script>");
  });
});
