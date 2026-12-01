import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootHarness, type Harness } from "./helpers/harness";
import { AppError } from "@/lib/server/errors";
import {
  clearTvSearchCacheForTests,
  getPlayer,
  getTv,
  playerCommand,
  searchTv,
  tvCommand,
  type PlayerDevice,
} from "@/lib/server/tv";
import { setYoutubeGatewayForTests, type OembedInfo, type YoutubeGateway } from "@/lib/youtube/client";
import type { TvTrackDTO } from "@/lib/domain/types";

class FakeYoutube implements YoutubeGateway {
  videos = new Map<string, OembedInfo | "private">();
  playlists = new Map<string, OembedInfo>();
  searches: string[] = [];
  results: TvTrackDTO[] = [];
  async video(id: string) {
    const v = this.videos.get(id);
    if (v === "private") throw new AppError(400, "bad_request", "That video is private.");
    return v ?? null;
  }
  async playlist(id: string) {
    return this.playlists.get(id) ?? null;
  }
  async search(q: string) {
    this.searches.push(q);
    return this.results;
  }
}

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const LIST = "PLabcdefghijklmnop";
const LIST2 = "PLzyxwvutsrqponmlk";

let h: Harness;
let yt: FakeYoutube;
/** The iPad playing the music, and another one on the floor. */
const tv: PlayerDevice = { id: "00000000-0000-4000-8000-0000000000aa", label: "Counter" };
const floor: PlayerDevice = { id: "00000000-0000-4000-8000-0000000000bb", label: "Floor 1" };

beforeAll(async () => {
  h = await bootHarness();
  // Stand-in for Supabase's realtime.send, to count what pings Music screens.
  await h.raw(null, `create schema realtime`);
  await h.raw(null, `create table realtime.sent (id serial primary key, topic text not null, event text not null)`);
  await h.raw(
    null,
    `create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void
     language sql as $$ insert into realtime.sent (topic, event) values (topic, event) $$`,
  );
});
afterAll(async () => {
  setYoutubeGatewayForTests(undefined);
  await h?.close();
});
beforeEach(async () => {
  await h.reset();
  await h.raw(null, `insert into public.devices (id, label) values ('${tv.id}', '${tv.label}'), ('${floor.id}', '${floor.label}')`);
  yt = new FakeYoutube();
  yt.videos.set(A, { title: "Track A", channel: "Chan A" });
  yt.videos.set(B, { title: "Track B", channel: "Chan B" });
  yt.videos.set(C, { title: "Track C", channel: null });
  yt.playlists.set(LIST, { title: "House Mix", channel: "Venue" });
  yt.playlists.set(LIST2, { title: "Late Night", channel: "Venue" });
  setYoutubeGatewayForTests(yt);
  clearTvSearchCacheForTests();
  delete process.env.YOUTUBE_API_KEY;
  await tvCommand(on(tv), { op: "claim-player" });
});

const staff = () => h.staff.actor;
/** Sam, signed in on that iPad. */
const on = (d: PlayerDevice) => ({ ...h.staff.actor, deviceId: d.id, deviceLabel: d.label });
const add = (link: string, durationS?: number) => tvCommand(staff(), { op: "add", link, durationS });
const tvBroadcasts = async () =>
  (await h.raw<{ n: number }>(null, `select count(*)::int as n from realtime.sent where topic = 'tv'`))[0]?.n ?? 0;
const status = async (videoId: string) =>
  (await h.sql<{ status: string }[]>`select status from public.tv_queue where video_id = ${videoId} order by added_at desc limit 1`)[0]
    ?.status;
const heartbeat = (positionS: number | null = 10, error: string | null = null) =>
  playerCommand(tv, { op: "heartbeat", positionS, durationS: 200, error });

describe("adding tracks", () => {
  it("plays the first track straight away and queues the rest, with who added them", async () => {
    let s = await add(`https://www.youtube.com/watch?v=${A}`, 213);
    expect(s.mode).toBe("queue");
    expect(s.now).toMatchObject({ videoId: A, title: "Track A", channel: "Chan A", durationS: 213, addedByName: "Sam Staff" });
    expect(s.queue).toEqual([]);

    s = await add(`https://youtu.be/${B}`);
    expect(s.now?.videoId).toBe(A);
    expect(s.queue.map((q) => [q.videoId, q.title, q.durationS, q.addedByName])).toEqual([[B, "Track B", null, "Sam Staff"]]);

    const p = await getPlayer();
    expect(p).toMatchObject({ mode: "queue", item: { videoId: A }, queuedCount: 1, upNext: [{ videoId: B }], startAtS: 0 });
  });

  it("refuses a track already waiting, a playlist-only link, junk, and videos YouTube won't give us", async () => {
    await add(A);
    await add(B);
    await expect(add(`https://m.youtube.com/watch?v=${B}`)).rejects.toMatchObject({ status: 409, message: /already in the queue/ });
    await expect(add(`https://www.youtube.com/playlist?list=${LIST}`)).rejects.toMatchObject({ status: 400, message: /playlist link/ });
    await expect(add("https://vimeo.com/123")).rejects.toMatchObject({ status: 400, message: /isn't a YouTube link/ });
    await expect(add("zzzzzzzzzzz")).rejects.toMatchObject({ status: 400, message: /doesn't have that video/ });
    yt.videos.set(C, "private");
    await expect(add(C)).rejects.toMatchObject({ status: 400, message: /private/ });
  });

  it("allows the track that's playing now to be queued again", async () => {
    await add(A);
    const s = await add(A);
    expect(s.queue.map((q) => q.videoId)).toEqual([A]);
  });

  it("stops at 100 waiting", async () => {
    await add(A); // playing
    await h.raw(
      null,
      `insert into public.tv_queue (video_id, title, position)
       select 'x' || lpad(g::text, 10, '0'), 'Filler', g + 10 from generate_series(1, 100) g`,
    );
    await expect(add(B)).rejects.toMatchObject({ status: 409, message: /queue is full/ });
  });
});

describe("the TV moving through the queue", () => {
  it("marks the finished track and plays the next; a repeat of the same report changes nothing", async () => {
    await add(A);
    await add(B);
    const first = (await getPlayer()).item!.id;
    let p = await playerCommand(tv, { op: "next", endedItemId: first, outcome: "played" });
    expect(p.item?.videoId).toBe(B);
    expect(await status(A)).toBe("played");

    // Another TV page (or a retry) reports the same track ending: still on B.
    p = await playerCommand(tv, { op: "next", endedItemId: first, outcome: "played" });
    expect(p.item?.videoId).toBe(B);
    expect(await status(B)).toBe("playing");

    p = await playerCommand(tv, { op: "next", endedItemId: p.item!.id, outcome: "failed", error: "The owner doesn't let this video play outside YouTube." });
    expect(p.mode).toBe("idle");
    expect(p.item).toBeNull();

    const s = await getTv();
    expect(s.mode).toBe("idle");
    expect(s.now).toBeNull();
    expect(s.recent.map((r) => [r.videoId, r.status, r.error])).toEqual([
      [B, "failed", "The owner doesn't let this video play outside YouTube."],
      [A, "played", null],
    ]);
  });

  it("asking with no track (a house track ended) never skips the queue track that's playing", async () => {
    await add(A);
    const p = await playerCommand(tv, { op: "next", endedItemId: null, outcome: "played" });
    expect(p.item?.videoId).toBe(A);
    expect(await status(A)).toBe("playing");
  });

  it("resumes a reloaded TV where the track was, if it reported recently", async () => {
    await add(A);
    await heartbeat(95);
    let p = await playerCommand(tv, { op: "resume" });
    expect(p).toMatchObject({ mode: "queue", item: { videoId: A }, startAtS: 95 });

    await h.raw(null, `update public.tv_state set now_position_at = now() - interval '20 minutes'`);
    p = await playerCommand(tv, { op: "resume" });
    expect(p.startAtS).toBe(0);
  });
});

describe("the house playlist", () => {
  it("plays when the queue is empty, and the TV says which track it's on", async () => {
    let s = await tvCommand(staff(), { op: "house", link: `https://www.youtube.com/playlist?list=${LIST}` });
    expect(s.mode).toBe("house");
    expect(s.house).toEqual({ playlistId: LIST, title: "House Mix" });
    expect(s.now).toBeNull();

    let p = await playerCommand(tv, { op: "now-playing", videoId: C, title: null, channel: null, houseIndex: 4 });
    expect(p.house).toEqual({ playlistId: LIST, index: 4 });
    s = await getTv();
    // No title from the player: looked up instead.
    expect(s.now).toMatchObject({ videoId: C, title: "Track C", itemId: null, addedByName: null });

    // Nothing queued: the TV asking what's next leaves the house track as it is.
    p = await playerCommand(tv, { op: "next", endedItemId: null, outcome: "played" });
    expect(p.mode).toBe("house");
    expect((await getTv()).now?.videoId).toBe(C);
  });

  it("lets a house track finish when something is added, then plays the queue, then goes back", async () => {
    await tvCommand(staff(), { op: "house", link: LIST });
    await playerCommand(tv, { op: "now-playing", videoId: C, title: "House C", channel: null, houseIndex: 2 });
    let s = await add(A);
    expect(s.mode).toBe("house");
    expect(s.now?.videoId).toBe(C);
    expect((await getPlayer()).queuedCount).toBe(1);

    // The house track at index 2 is done, so the playlist comes back at 3.
    let p = await playerCommand(tv, { op: "next", endedItemId: null, outcome: "played" });
    expect(p).toMatchObject({ mode: "queue", item: { videoId: A }, house: { playlistId: LIST, index: 3 } });

    // A late report from the house playlist is ignored once the queue has the TV.
    await playerCommand(tv, { op: "now-playing", videoId: B, title: "Late", channel: null, houseIndex: 3 });
    s = await getTv();
    expect(s.now?.videoId).toBe(A);

    p = await playerCommand(tv, { op: "next", endedItemId: p.item!.id, outcome: "played" });
    expect(p.mode).toBe("house");
    expect(p.house?.index).toBe(3);
  });

  it("taking it off while a track waits behind a house track plays the waiting track", async () => {
    await tvCommand(staff(), { op: "house", link: LIST });
    await add(A);
    const s = await tvCommand(staff(), { op: "house", link: null });
    expect(s).toMatchObject({ mode: "queue", now: { videoId: A }, house: null });
  });

  it("changing it clears the old track; removing it goes quiet; Mixes and single videos are refused", async () => {
    await tvCommand(staff(), { op: "house", link: LIST });
    await playerCommand(tv, { op: "now-playing", videoId: C, title: "House C", channel: null, houseIndex: 7 });
    let s = await tvCommand(staff(), { op: "house", link: `https://music.youtube.com/playlist?list=${LIST2}` });
    expect(s.house?.title).toBe("Late Night");
    expect(s.now).toBeNull();
    expect((await getPlayer()).house).toEqual({ playlistId: LIST2, index: 0 });

    s = await tvCommand(staff(), { op: "house", link: null });
    expect(s.mode).toBe("idle");
    expect(s.house).toBeNull();

    await expect(tvCommand(staff(), { op: "house", link: `https://www.youtube.com/watch?v=${A}&list=RD${A}` })).rejects.toMatchObject({
      status: 400,
      message: /Mix/,
    });
    await expect(tvCommand(staff(), { op: "house", link: `https://youtu.be/${A}` })).rejects.toMatchObject({ status: 400, message: /single video/ });
    await expect(tvCommand(staff(), { op: "house", link: "PLnotonyoutube1234" })).rejects.toMatchObject({ status: 400, message: /doesn't have that playlist/ });
  });
});

describe("staff controls", () => {
  it("Skip asks a connected TV to skip, and skips by itself when no TV is connected", async () => {
    await add(A);
    await add(B);
    await heartbeat();
    let s = await tvCommand(staff(), { op: "skip" });
    expect((await getPlayer()).skipSeq).toBe(1);
    expect(s.now?.videoId).toBe(A);

    await h.raw(null, `update public.tv_state set player_seen_at = now() - interval '5 minutes'`);
    s = await tvCommand(staff(), { op: "skip" });
    expect(s.now?.videoId).toBe(B);
    expect(await status(A)).toBe("skipped");
    expect((await getPlayer()).skipSeq).toBe(1);
  });

  it("Skip does nothing when nothing is playing", async () => {
    await tvCommand(staff(), { op: "skip" });
    expect((await getPlayer()).skipSeq).toBe(0);
  });

  it("Play next and Play now put a track at the front; Play now also skips", async () => {
    await add(A);
    await add(B);
    let s = await add(C);
    expect(s.queue.map((q) => q.videoId)).toEqual([B, C]);
    s = await tvCommand(staff(), { op: "play-next", itemId: s.queue[1].id });
    expect(s.queue.map((q) => q.videoId)).toEqual([C, B]);

    await heartbeat();
    s = await tvCommand(staff(), { op: "play-now", itemId: s.queue[1].id });
    expect(s.queue.map((q) => q.videoId)).toEqual([B, C]);
    expect((await getPlayer()).skipSeq).toBe(1);
  });

  it("Remove takes a waiting track off, skips the playing one, and Clear empties the queue", async () => {
    await add(A);
    await add(B);
    let s = await add(C);
    s = await tvCommand(staff(), { op: "remove", itemId: s.queue[0].id });
    expect(s.queue.map((q) => q.videoId)).toEqual([C]);
    expect(await status(B)).toBe("removed");

    await heartbeat();
    s = await tvCommand(staff(), { op: "remove", itemId: s.now!.itemId! });
    expect((await getPlayer()).skipSeq).toBe(1);

    s = await tvCommand(staff(), { op: "clear" });
    expect(s.queue).toEqual([]);
    // Removed tracks aren't "recently played".
    expect(s.recent).toEqual([]);
    await expect(tvCommand(staff(), { op: "remove", itemId: "00000000-0000-4000-8000-00000000ffff" })).rejects.toMatchObject({ status: 404 });
  });

  it("pause and volume reach the TV", async () => {
    await tvCommand(staff(), { op: "pause", paused: true });
    const s = await tvCommand(staff(), { op: "volume", volume: 35 });
    expect(s).toMatchObject({ paused: true, volume: 35 });
    expect(await getPlayer()).toMatchObject({ paused: true, volume: 35 });
  });
});

describe("the TV checking in", () => {
  it("shows staff it's connected, where it's up to, and what's stopping it", async () => {
    await tvCommand(staff(), { op: "release-player" });
    let s = await getTv();
    expect(s.player).toMatchObject({ deviceId: null, online: false, lastSeenAt: null, deviceLabel: null });
    s = await tvCommand(on(tv), { op: "claim-player" });
    expect(s.player).toMatchObject({ deviceId: tv.id, deviceLabel: "Counter", online: true });
    await add(A);
    await heartbeat(42.6, "Tap the video to start the music.");
    s = await getTv();
    expect(s.player).toMatchObject({ online: true, deviceLabel: "Counter", error: "Tap the video to start the music." });
    expect(s.now).toMatchObject({ positionS: 43, durationS: 200 });
    expect(s.now?.positionAt).not.toBeNull();

    await heartbeat(50, null);
    expect((await getTv()).player.error).toBeNull();
  });

  it("pings Music screens for changes staff see, but not for heartbeats", async () => {
    await add(A);
    const before = await tvBroadcasts();
    await heartbeat(10);
    await heartbeat(25);
    expect(await tvBroadcasts()).toBe(before);
    await tvCommand(staff(), { op: "pause", paused: true });
    expect(await tvBroadcasts()).toBeGreaterThan(before);
  });
});

describe("choosing the iPad that plays", () => {
  it("only the chosen iPad can move the queue, report or check in", async () => {
    await add(A);
    await add(B);
    const id = (await getPlayer()).item!.id;
    let p = await playerCommand(floor, { op: "next", endedItemId: id, outcome: "played" });
    expect(p).toMatchObject({ playerDeviceId: tv.id, item: { videoId: A } });
    await playerCommand(floor, { op: "heartbeat", positionS: 99, durationS: 100, error: "nope" });
    const s = await getTv();
    expect(s.now?.positionS).toBe(0);
    expect(s.player.error).toBeNull();
    p = await playerCommand(tv, { op: "next", endedItemId: id, outcome: "played" });
    expect(p.item?.videoId).toBe(B);
  });

  it("choosing another iPad moves the music there and pings every iPad", async () => {
    await add(A);
    const before = await tvBroadcasts();
    const s = await tvCommand(on(floor), { op: "claim-player" });
    expect(s.player).toMatchObject({ deviceId: floor.id, deviceLabel: "Floor 1", online: true, error: null });
    expect(await tvBroadcasts()).toBeGreaterThan(before);
    expect((await getPlayer()).playerDeviceId).toBe(floor.id);
    // The old player is told it isn't the one any more, and its reports do nothing.
    const p = await playerCommand(tv, { op: "resume" });
    expect(p.playerDeviceId).toBe(floor.id);
  });

  it("with no iPad chosen nothing claims to be playing, and Skip still moves the queue", async () => {
    await add(A);
    await add(B);
    await heartbeat();
    let s = await tvCommand(staff(), { op: "release-player" });
    expect(s.player).toMatchObject({ deviceId: null, online: false });
    s = await tvCommand(staff(), { op: "skip" });
    expect(s.now?.videoId).toBe(B);
  });
});

describe("search", () => {
  it("isn't available without a key", async () => {
    await expect(searchTv("pool hall classics")).rejects.toMatchObject({ status: 503, code: "youtube_not_configured" });
    expect((await getTv()).searchEnabled).toBe(false);
  });

  it("answers a repeat search from memory and refuses one letter", async () => {
    process.env.YOUTUBE_API_KEY = "test-key";
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    yt.results = [{ videoId: A, title: "Track A", channel: "Chan A", durationS: 200 }];
    expect(await searchTv("  Back  in Black ")).toEqual(yt.results);
    expect(await searchTv("back in black")).toEqual(yt.results);
    expect(yt.searches).toEqual(["Back in Black"]);
    await expect(searchTv("a")).rejects.toMatchObject({ status: 400 });
    expect((await getTv()).searchEnabled).toBe(true);
  });
});

describe("history is kept", () => {
  it("the app can't delete a track row", async () => {
    await add(A);
    const e = await h.rawError("timer_app", "delete from public.tv_queue");
    expect(e.code).toBe("42501");
  });
});
