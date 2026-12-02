import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import { audits } from "./helpers/util";
import { AppError } from "@/lib/server/errors";
import { newTableQr } from "@/lib/server/admin";
import { addCustomItem, pauseSession, startSession, stopSession } from "@/lib/server/sessions";
import { createSongRequest, customerSource, songsForPhone } from "@/lib/server/song-requests";
import { publicTable } from "@/lib/server/table-page";
import { clearTvSearchCacheForTests, getTv, playerCommand, searchTv, tvCommand, type PlayerDevice } from "@/lib/server/tv";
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
  async search(q: string): Promise<TvTrackDTO[]> {
    this.searches.push(q);
    return [{ videoId: A, title: "Track A", channel: "Chan A", durationS: 200 }];
  }
}

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const D = "ddddddddddd";
const PHONE = "203.0.113.7";
const OTHER_PHONE = "198.51.100.9";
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
  clearTvSearchCacheForTests();
  delete process.env.YOUTUBE_API_KEY;
});

const token = async (table: string) =>
  (await h.raw<{ public_token: string }>(null, `select public_token from public.tables where name = '${table}'`))[0].public_token;
const request = (link: string, opts: { table?: string; ip?: string } = {}) =>
  createSongRequest({ link, table: opts.table }, opts.ip ?? PHONE);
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
    const r2 = await request(B, { ip: OTHER_PHONE });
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
    await expect(createSongRequest({ link: 42 }, PHONE)).rejects.toMatchObject({ status: 400 });

    await request(A);
    await expect(request(A, { ip: OTHER_PHONE })).rejects.toMatchObject({ status: 409, message: /already been requested/ });
    await tvCommand(staff(), { op: "add", link: C });
    await expect(request(C, { ip: OTHER_PHONE })).rejects.toMatchObject({ status: 409 });
  });

  it("each phone gets three waiting at a time", async () => {
    await request(A);
    await request(B);
    await request(C);
    await expect(request(D)).rejects.toMatchObject({ status: 429, message: /3 requests waiting/ });
    // Another phone is unaffected.
    await expect(request(D, { ip: OTHER_PHONE })).resolves.toMatchObject({ status: "waiting" });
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
  it("is off without a key, and the music says so", async () => {
    await expect(searchTv("back in black", { source: customerSource(PHONE) })).rejects.toMatchObject({
      status: 503,
      code: "search_unavailable",
    });
    expect((await songsForPhone([])).music.searchEnabled).toBe(false);
  });

  it("each phone gets a handful; repeats come from memory and cost nothing", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    const me = { source: customerSource(PHONE) };
    for (let i = 0; i < 8; i++) await searchTv(`song ${i}`, me);
    await searchTv("song 3", me); // from memory
    await expect(searchTv("song 9", me)).rejects.toMatchObject({ status: 429 });
    await expect(searchTv("song 9", { source: customerSource(OTHER_PHONE) })).resolves.toHaveLength(1);
    expect(yt.searches).toHaveLength(9);
    expect((await songsForPhone([])).music.searchEnabled).toBe(true);
  });

  it("customers share 50 a day, and staff searches don't count against it", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    await h.raw(
      null,
      `insert into public.public_searches (source_hash) select md5(g::text) || md5(g::text) from generate_series(1, 50) g`,
    );
    await expect(searchTv("thunderstruck", { source: customerSource(PHONE) })).rejects.toMatchObject({ code: "search_unavailable" });
    expect((await songsForPhone([])).music.searchEnabled).toBe(false);
    await expect(searchTv("thunderstruck")).resolves.toHaveLength(1);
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
