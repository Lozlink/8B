import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The phone id lives in a cookie; give the routes a jar to read and set (as loyalty-routes.test.ts).
const mocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  const hdrs = new Map<string, string>();
  return {
    store,
    hdrs,
    jar: {
      get: (name: string) => (store.has(name) ? { name, value: store.get(name) as string } : undefined),
      has: (name: string) => store.has(name),
      set: (name: string, value: string) => void store.set(name, value),
      delete: (name: string) => void store.delete(name),
    },
    headerBag: { get: (name: string) => hdrs.get(name.toLowerCase()) ?? null },
  };
});
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
  after: () => undefined,
}));
vi.mock("next/headers", () => ({
  cookies: async () => mocks.jar,
  headers: async () => mocks.headerBag,
}));

import { bootHarness, type Harness } from "./helpers/harness";
import { audits } from "./helpers/util";
import { AppError } from "@/lib/server/errors";
import { newTableQr } from "@/lib/server/admin";
import { addCustomItem, pauseSession, startSession, stopSession } from "@/lib/server/sessions";
import { createSongRequest, customerPhone, customerSource, songsForPhone } from "@/lib/server/song-requests";
import { publicTable } from "@/lib/server/table-page";
import { getTv, playerCommand, searchTv, tvCommand, type PlayerDevice } from "@/lib/server/tv";
import { setYoutubeGatewayForTests, type OembedInfo, type YoutubeGateway } from "@/lib/youtube/client";
import type { TvTrackDTO } from "@/lib/domain/types";

class FakeYoutube implements YoutubeGateway {
  videos = new Map<string, OembedInfo | "private">();
  searches: string[] = [];
  async video(id: string) {
    const v = this.videos.get(id);
    if (v === "private") throw new AppError(400, "bad_request", "That video is private.");
    return v ?? null;
  }
  async playlist() {
    return null;
  }
  /** Searches YouTube finds nothing for. */
  nothingFor = new Set<string>();
  async search(q: string): Promise<TvTrackDTO[]> {
    this.searches.push(q);
    if (this.nothingFor.has(q)) return [];
    return [{ videoId: A, title: "Track A", channel: "Chan A", durationS: 200 }];
  }
}

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const D = "ddddddddddd";
const PHONE = "203.0.113.7";
const OTHER_PHONE = "198.51.100.9";
/** The phone ids a request is sent from, apart from the address. */
const ME = "11111111-1111-4111-8111-111111111111";
const YOU = "22222222-2222-4222-8222-222222222222";
const phoneN = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const player: PlayerDevice = { id: "00000000-0000-4000-8000-0000000000aa", label: "Counter" };

let h: Harness;
let yt: FakeYoutube;

beforeAll(async () => {
  h = await bootHarness();
});
afterAll(async () => {
  setYoutubeGatewayForTests(undefined);
  await h?.close();
});
beforeEach(async () => {
  await h.reset();
  await h.raw(null, `insert into public.devices (id, label) values ('${player.id}', '${player.label}')`);
  yt = new FakeYoutube();
  for (const [id, title] of [
    [A, "Track A"],
    [B, "Track B"],
    [C, "Track C"],
    [D, "Track D"],
  ] as const) {
    yt.videos.set(id, { title, channel: "Chan" });
  }
  setYoutubeGatewayForTests(yt);
  mocks.store.clear();
  mocks.hdrs.clear();
  delete process.env.YOUTUBE_API_KEY;
});

const token = async (table: string) =>
  (await h.raw<{ public_token: string }>(null, `select public_token from public.tables where name = '${table}'`))[0].public_token;
const request = (link: string, opts: { table?: string; ip?: string; phone?: string } = {}) =>
  createSongRequest({ link, table: opts.table }, { phone: opts.phone ?? ME, ip: opts.ip ?? PHONE });
/** A customer's search as the route makes it. */
const customer = (phone = ME, ip = PHONE) => ({ phone: customerPhone(phone), source: customerSource(ip) });
const staff = () => h.staff.actor;
const onPlayer = () => ({ ...h.staff.actor, deviceId: player.id, deviceLabel: player.label });

describe("table codes", () => {
  it("every table has its own random code, and a new table gets one too", async () => {
    const rows = await h.raw<{ public_token: string }>(null, `select public_token from public.tables`);
    expect(rows.length).toBe(7);
    expect(new Set(rows.map((r) => r.public_token)).size).toBe(7);
    for (const r of rows) expect(r.public_token).toMatch(/^[A-Za-z0-9_-]{10,32}$/);
  });

  it("an unknown or malformed code is a plain 404", async () => {
    await expect(publicTable("nothinghere12")).rejects.toMatchObject({ status: 404, message: /no longer in use/ });
    await expect(publicTable("../../etc")).rejects.toMatchObject({ status: 404 });
  });

  it("a new code retires the old one, and the audit keeps both", async () => {
    const id = h.tableId("Table 3");
    const old = await token("Table 3");
    await newTableQr(h.staff.managerActor, h.staff.manager, id, "Photo of the code going round");
    const fresh = await token("Table 3");
    expect(fresh).not.toBe(old);
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{12}$/);
    await expect(publicTable(old)).rejects.toMatchObject({ status: 404 });
    expect((await publicTable(fresh)).tableName).toBe("Table 3");
    const [a] = await audits(h, id, "table.qr_replaced");
    expect(a.before).toMatchObject({ publicToken: old });
    expect(a.after).toMatchObject({ publicToken: fresh });
  });
});

describe("a table's page shows the time and the amount, nothing else", () => {
  it("free table: no bill", async () => {
    const t = await publicTable(await token("Table 2"));
    expect(t).toEqual({ serverNow: expect.any(String), tableName: "Table 2", bill: null });
  });

  it("running: time so far and the live amount, items included", async () => {
    const started = new Date(Date.now() - 57 * 60_000);
    const { sessionId } = await startSession(staff(), h.tableId("Table 2"), started, { customerName: "Sam", note: "birthday" });
    await addCustomItem(staff(), sessionId, "Chips", 500);
    const t = await publicTable(await token("Table 2"));
    expect(t.bill?.state).toBe("running");
    expect(t.bill?.elapsedS).toBeGreaterThanOrEqual(57 * 60);
    expect(t.bill?.elapsedS).toBeLessThan(58 * 60);
    // 57 min rounds to an hour at $25/h, plus the $5 item.
    expect(t.bill?.amountCents).toBe(3000);
    // Only time and amount: nothing about who, what or when.
    expect(Object.keys(t.bill ?? {}).sort()).toEqual(["amountCents", "elapsedS", "state"]);
    expect(JSON.stringify(t)).not.toMatch(/Sam|birthday|Chips/);
  });

  it("paused, then stopped: the stopped amount is the bill's own total", async () => {
    const { sessionId } = await startSession(staff(), h.tableId("Table 4"), new Date(Date.now() - 40 * 60_000));
    await pauseSession(staff(), sessionId);
    let t = await publicTable(await token("Table 4"));
    expect(t.bill?.state).toBe("paused");
    await stopSession(staff(), sessionId);
    t = await publicTable(await token("Table 4"));
    const [s] = await h.raw<{ total_cents: number }>(null, `select total_cents from public.sessions where id = '${sessionId}'`);
    expect(t.bill).toMatchObject({ state: "stopped", amountCents: s.total_cents });
  });
});

describe("sending a request", () => {
  it("from a table or from the general code; staff see where it came from", async () => {
    const r1 = await request(`https://youtu.be/${A}`, { table: await token("Table 3") });
    const r2 = await request(B, { ip: OTHER_PHONE, phone: YOU });
    expect(r1).toMatchObject({ videoId: A, title: "Track A", status: "waiting", ahead: null });
    expect(r2.status).toBe("waiting");
    const s = await getTv();
    expect(s.requests.map((r) => [r.videoId, r.tableName])).toEqual([
      [A, "Table 3"],
      [B, null],
    ]);
    expect(s.queue).toEqual([]);
  });

  it("refuses junk, playlists, unknown videos, a retired table code, and anything already lined up", async () => {
    await expect(request("hello")).rejects.toMatchObject({ status: 400, message: /YouTube link/ });
    await expect(request("https://www.youtube.com/playlist?list=PLabcdefghijklmnop")).rejects.toMatchObject({ status: 400, message: /single video/ });
    await expect(request("zzzzzzzzzzz")).rejects.toMatchObject({ status: 400, message: /Couldn't find/ });
    await expect(request(A, { table: "nothinghere12" })).rejects.toMatchObject({ status: 404 });
    await expect(createSongRequest({ link: 42 }, { phone: ME, ip: PHONE })).rejects.toMatchObject({ status: 400 });

    await request(A);
    await expect(request(A, { ip: OTHER_PHONE, phone: YOU })).rejects.toMatchObject({ status: 409, message: /already been requested/ });
    await tvCommand(staff(), { op: "add", link: C });
    await expect(request(C, { ip: OTHER_PHONE, phone: YOU })).rejects.toMatchObject({ status: 409 });
  });

  it("each phone gets three waiting at a time", async () => {
    await request(A);
    await request(B);
    await request(C);
    await expect(request(D)).rejects.toMatchObject({ status: 429, message: /3 requests waiting/ });
    // Another phone is unaffected.
    await expect(request(D, { ip: OTHER_PHONE, phone: YOU })).resolves.toMatchObject({ status: "waiting" });
  });

  it("two phones on one address each get their own three waiting", async () => {
    for (const id of [A, B, C]) await request(id);
    await expect(request(D)).rejects.toMatchObject({ status: 429, message: /3 requests waiting/ });
    for (const id of ["eeeeeeeeeee", "fffffffffff", "ggggggggggg"]) {
      yt.videos.set(id, { title: id, channel: "Chan" });
      await expect(request(id, { phone: YOU })).resolves.toMatchObject({ status: "waiting" });
    }
    await expect(request(D, { phone: YOU })).rejects.toMatchObject({ status: 429, message: /3 requests waiting/ });
  });

  it("each phone gets eight an hour, and the hour moves on", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `v${String(i).padStart(10, "0")}`);
    for (const id of ids) yt.videos.set(id, { title: id, channel: "Chan" });
    for (const id of ids.slice(0, 8)) {
      const r = await request(id);
      await tvCommand(staff(), { op: "decline-request", requestId: r.id });
    }
    await expect(request(ids[8])).rejects.toMatchObject({ status: 429, message: /sent a lot/ });
    // Another phone behind the same address still can.
    await expect(request(ids[8], { phone: YOU })).resolves.toMatchObject({ status: "waiting" });
    await h.raw(null, `update public.song_requests set created_at = now() - interval '2 hours' where phone_hash = '${customerPhone(ME)}'`);
    await expect(request(ids[9])).resolves.toMatchObject({ status: "waiting" });
  });

  it("one address has 24 waiting at most, however many phones are behind it, and another address is unaffected", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `w${String(i).padStart(10, "0")}`);
    for (const id of ids) yt.videos.set(id, { title: id, channel: "Chan" });
    // Eight phones, three each.
    for (let i = 0; i < 24; i++) await request(ids[i], { phone: phoneN(Math.floor(i / 3) + 1) });
    await expect(request(ids[24], { phone: phoneN(99) })).rejects.toMatchObject({
      status: 429,
      message: "Too many requests are waiting. Try again soon.",
    });
    await expect(request(ids[24], { phone: phoneN(99), ip: OTHER_PHONE })).resolves.toMatchObject({ status: "waiting" });
  });

  it("one address has 60 an hour at most, and rows from before phone ids count towards it", async () => {
    const source = customerSource(PHONE);
    await h.raw(
      null,
      `insert into public.song_requests (video_id, title, status, source_hash, created_at, decided_at)
       select 'old' || lpad(g::text, 8, '0'), 'Old', 'declined', '${source}', now() - interval '10 minutes', now() - interval '5 minutes'
       from generate_series(1, 60) g`,
    );
    await expect(request(A, { phone: phoneN(1) })).rejects.toMatchObject({
      status: 429,
      message: "Too many requests from here right now. Try again later.",
    });
    await expect(request(A, { phone: phoneN(1), ip: OTHER_PHONE })).resolves.toMatchObject({ status: "waiting" });
  });

  it("old pending rows with no phone id count towards the address's waiting", async () => {
    const source = customerSource(PHONE);
    await h.raw(
      null,
      `insert into public.song_requests (video_id, title, status, source_hash)
       select 'pen' || lpad(g::text, 8, '0'), 'Old', 'pending', '${source}' from generate_series(1, 24) g`,
    );
    await expect(request(A, { phone: phoneN(1) })).rejects.toMatchObject({ status: 429, message: /Too many requests are waiting/ });
  });

  it("stores only hashes", async () => {
    await request(A);
    const [row] = await h.raw<{ source_hash: string; phone_hash: string }>(null, `select source_hash, phone_hash from public.song_requests`);
    expect(row.phone_hash).toBe(customerPhone(ME));
    expect(row.phone_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.source_hash).toBe(customerSource(PHONE));
    expect(row.phone_hash).not.toBe(row.source_hash);
  });

  it("stops when staff switch requests off", async () => {
    const s = await tvCommand(staff(), { op: "requests-open", open: false });
    expect(s.requestsOpen).toBe(false);
    await expect(request(A)).rejects.toMatchObject({ status: 423, code: "requests_closed" });
    expect((await songsForPhone([])).music.requestsOpen).toBe(false);
  });
});

describe("staff deciding", () => {
  it("approving puts it on the queue; the phone sees it move through", async () => {
    await tvCommand(onPlayer(), { op: "claim-player" });
    await tvCommand(staff(), { op: "add", link: C }); // playing
    await tvCommand(staff(), { op: "add", link: D }); // queued
    const r = await request(A, { table: await token("Table 1") });
    const reqId = (await getTv()).requests[0].id;
    const s = await tvCommand(staff(), { op: "approve-request", requestId: reqId });
    expect(s.requests).toEqual([]);
    expect(s.queue.map((q) => [q.videoId, q.addedByName])).toEqual([
      [D, "Sam Staff"],
      [A, "Sam Staff"],
    ]);

    let mine = (await songsForPhone([r.id])).requests;
    expect(mine[0]).toMatchObject({ status: "queued", ahead: 2 });

    // C finishes, D finishes: A is on.
    for (let i = 0; i < 2; i++) {
      const p = await playerCommand(player, { op: "next", endedItemId: (await getTv()).now!.itemId, outcome: "played" });
      expect(p.item).not.toBeNull();
    }
    mine = (await songsForPhone([r.id])).requests;
    expect(mine[0]).toMatchObject({ status: "playing", ahead: null });
    await playerCommand(player, { op: "next", endedItemId: (await getTv()).now!.itemId, outcome: "played" });
    expect((await songsForPhone([r.id])).requests[0].status).toBe("played");
  });

  it("approving something already queued joins it instead of adding it twice", async () => {
    const r = await request(A);
    await tvCommand(staff(), { op: "add", link: B }); // playing
    await tvCommand(staff(), { op: "add", link: A }); // queued by staff meanwhile
    const s = await tvCommand(staff(), { op: "approve-request", requestId: r.id });
    expect(s.queue.map((q) => q.videoId)).toEqual([A]);
    expect((await songsForPhone([r.id])).requests[0]).toMatchObject({ status: "queued", ahead: 1 });
  });

  it("declining, deciding twice, and requests left over three hours", async () => {
    const r1 = await request(A);
    const r2 = await request(B);
    await tvCommand(staff(), { op: "decline-request", requestId: r1.id });
    await expect(tvCommand(staff(), { op: "approve-request", requestId: r1.id })).rejects.toMatchObject({ status: 409 });
    await expect(
      tvCommand(staff(), { op: "approve-request", requestId: "00000000-0000-4000-8000-00000000ffff" }),
    ).rejects.toMatchObject({ status: 404 });

    await h.raw(null, `update public.song_requests set created_at = now() - interval '4 hours' where id = '${r2.id}'`);
    expect((await getTv()).requests).toEqual([]);
    await expect(tvCommand(staff(), { op: "approve-request", requestId: r2.id })).rejects.toMatchObject({ status: 409, message: /3 hours/ });
    const mine = (await songsForPhone([r1.id, r2.id, "not-a-uuid"])).requests;
    expect(mine.map((m) => m.status)).toEqual(["not_played", "not_played"]);
  });

  it("what was asked for can't be changed or deleted by the app", async () => {
    const r = await request(A);
    expect((await h.rawError("timer_app", `update public.song_requests set title = 'x' where id = '${r.id}'`)).code).toBe("42501");
    expect((await h.rawError("timer_app", `delete from public.song_requests`)).code).toBe("42501");
  });
});

describe("customers' search", () => {
  const cacheRows = () => h.raw<{ key: string; results: unknown; age: number }>(null, `select key, results, extract(epoch from now() - fetched_at)::int as age from public.youtube_search_cache`);
  const spent = async () => (await h.raw<{ n: number }>(null, `select count(*)::int as n from public.public_searches`))[0].n;

  it("is off without a key, and the music says so", async () => {
    await expect(searchTv("back in black", customer())).rejects.toMatchObject({
      status: 503,
      code: "search_unavailable",
    });
    expect((await songsForPhone([])).music.searchEnabled).toBe(false);
  });

  it("each phone gets a handful; repeats come from the database and cost nothing", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    for (let i = 0; i < 8; i++) await searchTv(`song ${i}`, customer());
    await searchTv("song 3", customer()); // already kept
    await expect(searchTv("song 9", customer())).rejects.toMatchObject({ status: 429 });
    // Another phone on the same address has its own handful.
    await expect(searchTv("song 9", customer(YOU))).resolves.toHaveLength(1);
    expect(yt.searches).toHaveLength(9);
    expect(await spent()).toBe(9);
    expect((await songsForPhone([])).music.searchEnabled).toBe(true);
  });

  it("an address has 24 every ten minutes, across phones; another address is unaffected", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    for (let i = 0; i < 24; i++) await searchTv(`song ${i}`, customer(phoneN(Math.floor(i / 8) + 1)));
    await expect(searchTv("song 24", customer(phoneN(50)))).rejects.toMatchObject({
      status: 429,
      message: "Too many searches. Try again in a few minutes.",
    });
    await expect(searchTv("song 24", customer(phoneN(50), OTHER_PHONE))).resolves.toHaveLength(1);
    // Later, the same address can search again.
    await h.raw(null, `update public.public_searches set at = now() - interval '11 minutes'`);
    await expect(searchTv("song 25", customer(phoneN(50)))).resolves.toHaveLength(1);
  });

  it("customers share 50 a day, and staff searches don't count against it", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    await h.raw(
      null,
      `insert into public.public_searches (source_hash) select md5(g::text) || md5(g::text) from generate_series(1, 50) g`,
    );
    await expect(searchTv("thunderstruck", customer())).rejects.toMatchObject({ code: "search_unavailable" });
    expect((await songsForPhone([])).music.searchEnabled).toBe(false);
    await expect(searchTv("thunderstruck")).resolves.toHaveLength(1);
  });

  it("a repeat costs neither YouTube nor a customer search, and the answer is in the table", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    await searchTv("Back in Black", customer());
    // Nothing is held in memory: the answer comes from the row, whoever asks.
    const rows = await cacheRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].results).toEqual([{ videoId: A, title: "Track A", channel: "Chan A", durationS: 200 }]);
    expect(await searchTv("  back  IN black ", customer(YOU, OTHER_PHONE))).toEqual(rows[0].results);
    expect(await searchTv("back in black")).toEqual(rows[0].results);
    expect(yt.searches).toHaveLength(1);
    expect(await spent()).toBe(1);
  });

  it("keeps a hash of the words, not the words", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    await searchTv("Thunderstruck", customer());
    const [row] = await cacheRows();
    expect(row.key).toMatch(/^[0-9a-f]{64}$/);
    const [all] = await h.raw<{ t: string }>(null, `select t::text as t from public.youtube_search_cache t`);
    expect(all.t.toLowerCase()).not.toContain("thunderstruck");
  });

  it("a row older than seven days is searched again and refreshed", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    await searchTv("Back in Black");
    await h.raw(null, `update public.youtube_search_cache set fetched_at = now() - interval '8 days'`);
    await searchTv("back in black");
    expect(yt.searches).toHaveLength(2);
    const rows = await cacheRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].age).toBeLessThan(60);
    expect(rows[0].results).toHaveLength(1);
  });

  it("expired rows are emptied when another search is kept", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    await searchTv("old song");
    await h.raw(null, `update public.youtube_search_cache set fetched_at = now() - interval '8 days'`);
    await searchTv("new song");
    const rows = await h.raw<{ results: unknown[]; fresh: boolean }>(
      null,
      `select results, fetched_at > now() - interval '7 days' as fresh from public.youtube_search_cache order by fresh`,
    );
    expect(rows.map((r) => [r.fresh, r.results.length])).toEqual([
      [false, 0],
      [true, 1],
    ]);
  });

  it("an answer with nothing in it isn't kept: the same search asks YouTube again", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    yt.nothingFor.add("no such song");
    await expect(searchTv("no such song")).resolves.toEqual([]);
    expect(await h.raw(null, `select key from public.youtube_search_cache`)).toHaveLength(0);
    // YouTube finds it the next day: nothing stale stands in the way.
    yt.nothingFor.clear();
    await expect(searchTv("no such song")).resolves.toHaveLength(1);
    expect(yt.searches).toEqual(["no such song", "no such song"]);
    // And a row that somehow holds nothing usable is treated as no row.
    await h.raw(null, `update public.youtube_search_cache set results = '[{"junk": true}]'::jsonb`);
    await expect(searchTv("no such song")).resolves.toHaveLength(1);
    expect(yt.searches).toHaveLength(3);
  });

  it("a search YouTube answered still succeeds if keeping it fails", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // The app's role can read the table but not write it.
    await h.raw(null, `revoke insert on public.youtube_search_cache from timer_app`);
    try {
      await expect(searchTv("broken store")).resolves.toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("[youtube]"), expect.anything());
    } finally {
      await h.raw(null, `grant insert on public.youtube_search_cache to timer_app`);
      warn.mockRestore();
    }
  });
});

describe("a phone's id", () => {
  const forget = () => mocks.store.delete("8bl_phone");

  it("is given on the first call, kept after, replaced when forged, and counted by the route", async () => {
    const { phoneId } = await import("@/lib/server/phone");
    const first = await phoneId();
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    const cookie = mocks.store.get("8bl_phone");
    expect(cookie).toBeTruthy();
    expect(await phoneId()).toBe(first);
    expect(mocks.store.get("8bl_phone")).toBe(cookie);

    mocks.store.set("8bl_phone", "garbage");
    const second = await phoneId();
    expect(second).not.toBe(first);
    expect(mocks.store.get("8bl_phone")).not.toBe("garbage");

    // A token with a made-up id and the wrong key.
    const forged = `${cookie?.split(".")[0]}.${Buffer.from(JSON.stringify({ sub: ME })).toString("base64url")}.AAAA`;
    mocks.store.set("8bl_phone", forged);
    expect(await phoneId()).not.toBe(ME);
    forget();
  });

  it("the routes count a phone by its cookie", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    mocks.hdrs.set("x-forwarded-for", PHONE);
    const { POST } = await import("@/app/api/public/songs/route");
    const send = (link: string) =>
      POST(new Request("https://example.test/api/public/songs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link }) }));
    for (const id of [A, B, C]) expect((await send(id)).status).toBe(200);
    expect((await send(D)).status).toBe(429);
    forget(); // a different phone on the same address
    expect((await send(D)).status).toBe(200);
  });
});

describe("what's playing, as customers see it", () => {
  it("only while an iPad is actually playing it", async () => {
    await tvCommand(staff(), { op: "add", link: A });
    expect((await songsForPhone([])).music.nowPlaying).toBeNull();
    await tvCommand(onPlayer(), { op: "claim-player" });
    expect((await songsForPhone([])).music.nowPlaying).toEqual({ videoId: A, title: "Track A", channel: "Chan" });
    await tvCommand(staff(), { op: "pause", paused: true });
    expect((await songsForPhone([])).music.nowPlaying).toBeNull();
  });
});
