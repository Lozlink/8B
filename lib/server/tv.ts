import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PublicMusicDTO, TvDTO, TvItemStatus, TvMode, TvPlayerDTO, TvQueueItemDTO, TvTrackDTO } from "@/lib/domain/types";
import { isMixId, isPlaylistId, parseYoutubeLink } from "@/lib/domain/youtube";
import { youtube } from "@/lib/youtube/client";
import type { Actor } from "./auth";
import { db, withTx, type Db, type Tx } from "./db";
import { youtubeApiKey } from "./env";
import { AppError, badRequest, conflict, notFound, tooMany } from "./errors";
import { uuid } from "./schemas";

/*
 * Music: YouTube played by one of the iPads, which AirPlays it to the Sonos (docs/MUSIC.md). The
 * names (tv_*, Tv*) are from the first version, which played on a TV.
 *
 * Staff (any signed-in staff member, on any iPad) add tracks, reorder and remove them, pause, skip,
 * set the volume and choose a house playlist. One iPad is chosen as the player ("Play music on
 * this iPad", stored as tv_state.player_device_id); the player inside the staff app on that iPad
 * plays. Player calls from any other device change nothing, so two iPads can never both play.
 *
 * Who moves what:
 *   - The server owns the queue and the controls. Every change takes the single tv_state row's
 *     lock first, so two iPads can't interleave.
 *   - The player moves from one track to the next: it says when a track ended, was skipped or failed
 *     (`next`), and the server answers with what to play. A stale `next` (a retry, or a late report
 *     for a track that's no longer on) changes nothing.
 *   - The server moves on by itself only when the player can't: from idle as soon as there is something
 *     to play, and Skip while no player is connected.
 *   - Skip and Play now don't reach into the player; they bump `skip_seq`, and the player skips once per
 *     increase it sees.
 *
 * House tracks aren't in tv_queue: the player plays the playlist itself and reports each track it moves
 * on to (`now-playing`) so the Music screen can show it.
 */

const ONLINE_S = 45;
const MAX_QUEUED = 100;
const RECENT = 10;
const UP_NEXT = 3;
/** A playhead reported longer ago than this isn't worth resuming from. */
const RESUME_WINDOW_S = 600;
/**
 * How long a search is remembered (public.youtube_search_cache). A week is long enough that the
 * regular requests of a week cost one search; YouTube's API terms allow keeping results for up to
 * 30 days.
 */
const SEARCH_TTL = "7 days";
/** A customer's request still waiting after this long has dropped off the staff list. */
export const REQUEST_LAPSE_MIN = 180;
/**
 * Customers' share of YouTube searches: the Data API allows about 100 a day in all, and staff
 * need the rest. Each phone also gets a handful every ten minutes. Phones on the venue Wi-Fi share
 * an address, so the address gets a higher ceiling of its own; that is also what catches a phone
 * that throws its cookie away. Answers from the cache are free.
 */
const CUSTOMER_SEARCHES_PER_DAY = 50;
const CUSTOMER_SEARCHES_PER_PHONE = { minutes: 10, max: 8 } as const;
const CUSTOMER_SEARCHES_PER_ADDRESS = { minutes: 10, max: 24 } as const;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

const link = z.string().trim().min(1, "Paste a YouTube link").max(500);
const videoIdSchema = z.string().regex(/^[A-Za-z0-9_-]{11}$/, "Invalid video id");
const seconds = z.number().min(0).max(86_400);

export const tvCommandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), link, durationS: z.number().int().min(0).max(86_400).optional() }),
  z.object({ op: z.literal("remove"), itemId: uuid }),
  z.object({ op: z.literal("play-next"), itemId: uuid }),
  z.object({ op: z.literal("play-now"), itemId: uuid }),
  z.object({ op: z.literal("skip") }),
  z.object({ op: z.literal("pause"), paused: z.boolean() }),
  z.object({ op: z.literal("volume"), volume: z.number().int().min(0).max(100) }),
  z.object({ op: z.literal("clear") }),
  z.object({ op: z.literal("house"), link: link.nullable() }),
  z.object({ op: z.literal("claim-player") }),
  z.object({ op: z.literal("release-player") }),
  z.object({ op: z.literal("approve-request"), requestId: uuid }),
  z.object({ op: z.literal("decline-request"), requestId: uuid }),
  z.object({ op: z.literal("requests-open"), open: z.boolean() }),
]);
export type TvCommand = z.infer<typeof tvCommandSchema>;

export const playerCommandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("resume") }),
  z.object({
    op: z.literal("next"),
    endedItemId: uuid.nullable(),
    outcome: z.enum(["played", "skipped", "failed"]),
    error: z.string().max(2000).optional(),
  }),
  z.object({
    op: z.literal("now-playing"),
    videoId: videoIdSchema,
    title: z.string().max(2000).nullable(),
    channel: z.string().max(2000).nullable(),
    houseIndex: z.number().int().min(0).max(100_000).nullable(),
  }),
  z.object({
    op: z.literal("heartbeat"),
    positionS: seconds.nullable(),
    durationS: seconds.nullable(),
    error: z.string().max(2000).nullable(),
  }),
]);
export type PlayerCommand = z.infer<typeof playerCommandSchema>;

export interface PlayerDevice {
  id: string;
  label: string;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface StateRow {
  mode: TvMode;
  now_item_id: string | null;
  now_video_id: string | null;
  now_title: string | null;
  now_channel: string | null;
  now_duration_s: number | null;
  now_position_s: number | null;
  now_position_at: Date | null;
  paused: boolean;
  volume: number;
  skip_seq: number;
  house_playlist_id: string | null;
  house_title: string | null;
  house_index: number;
  player_seen_at: Date | null;
  player_device_id: string | null;
  player_error: string | null;
  requests_open: boolean;
}

interface ItemRow {
  id: string;
  video_id: string;
  title: string;
  channel: string | null;
  duration_s: number | null;
  status: TvItemStatus;
  added_at: Date;
  added_by_name: string | null;
  ended_at: Date | null;
  error: string | null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** One line, at most `max` characters; blank → null. */
function clean(s: string | null | undefined, max: number): string | null {
  const t = (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

const toItem = (r: ItemRow): TvQueueItemDTO => ({
  id: r.id,
  videoId: r.video_id,
  title: r.title,
  channel: r.channel,
  durationS: r.duration_s,
  status: r.status,
  addedAt: r.added_at.toISOString(),
  addedByName: r.added_by_name,
  endedAt: iso(r.ended_at),
  error: r.error,
});

const ITEM_COLUMNS = (q: Db) => q`
  i.id, i.video_id, i.title, i.channel, i.duration_s, i.status, i.added_at, i.ended_at, i.error,
  st.name as added_by_name`;

async function lockState(tx: Tx): Promise<StateRow> {
  await tx`set local lock_timeout = '5s'`;
  const [s] = await tx<StateRow[]>`select * from public.tv_state where id = 1 for update`;
  if (!s) throw new AppError(500, "internal", "Music isn't set up in the database yet. The latest migration needs to run.");
  return s;
}

/** Records that the player just checked in. Not broadcast: last-seen isn't something staff watch live. */
async function touchPlayer(q: Db): Promise<void> {
  await q`update public.tv_state set player_seen_at = now() where id = 1`;
}

/** Only the chosen iPad plays. Anything else asking is told who is (and stays off). */
const isPlayer = (s: StateRow, device: PlayerDevice): boolean => s.player_device_id === device.id;

async function playerOnline(q: Db): Promise<boolean> {
  const [r] = await q<{ online: boolean }[]>`
    select coalesce(player_device_id is not null and player_seen_at > now() - make_interval(secs => ${ONLINE_S}), false) as online
    from public.tv_state where id = 1`;
  return r?.online ?? false;
}

/**
 * Moves on to what should play now: the first queued track, else the house playlist, else nothing.
 * Already on the house playlist with nothing queued: leaves it be (the player is on the next house
 * track and will say which).
 */
async function advance(tx: Tx, s: StateRow): Promise<void> {
  const [next] = await tx<{ id: string; video_id: string; title: string; channel: string | null; duration_s: number | null }[]>`
    select id, video_id, title, channel, duration_s from public.tv_queue
    where status = 'queued' order by position, added_at limit 1 for update`;
  if (next) {
    await tx`update public.tv_queue set status = 'playing', started_at = now() where id = ${next.id}`;
    // Leaving the house playlist: the house track that was on is done (it ended, was skipped, or
    // had only just started when the queue took over), so the playlist comes back at the one after.
    await tx`
      update public.tv_state set mode = 'queue', now_item_id = ${next.id}, now_video_id = ${next.video_id},
        now_title = ${next.title}, now_channel = ${next.channel}, now_duration_s = ${next.duration_s},
        now_position_s = 0, now_position_at = now(),
        house_index = case when mode = 'house' then house_index + 1 else house_index end
      where id = 1`;
    return;
  }
  const mode: TvMode = s.house_playlist_id ? "house" : "idle";
  if (s.mode === "house" && mode === "house") return;
  await tx`
    update public.tv_state set mode = ${mode}, now_item_id = null, now_video_id = null, now_title = null,
      now_channel = null, now_duration_s = null, now_position_s = null, now_position_at = null
    where id = 1`;
}

/** Ends the track playing now (`status`), if `itemId` is still it, and moves on. false when stale. */
async function finish(tx: Tx, s: StateRow, itemId: string, status: "played" | "skipped" | "failed", error: string | null): Promise<boolean> {
  if (s.mode !== "queue" || s.now_item_id !== itemId) return false;
  await tx`
    update public.tv_queue set status = ${status}, ended_at = now(), error = ${status === "failed" ? error : null}
    where id = ${itemId} and status = 'playing'`;
  await advance(tx, s);
  return true;
}

// ---------------------------------------------------------------------------
// What staff see
// ---------------------------------------------------------------------------

async function tvDto(q: Db): Promise<TvDTO> {
  const [s] = await q<(StateRow & { online: boolean; device_label: string | null; server_now: Date })[]>`
    select s.*,
      coalesce(s.player_device_id is not null and s.player_seen_at > now() - make_interval(secs => ${ONLINE_S}), false) as online,
      d.label as device_label, now() as server_now
    from public.tv_state s left join public.devices d on d.id = s.player_device_id
    where s.id = 1`;
  if (!s) throw new AppError(500, "internal", "Music isn't set up in the database yet. The latest migration needs to run.");

  const queue = await q<ItemRow[]>`
    select ${ITEM_COLUMNS(q)} from public.tv_queue i left join public.staff st on st.id = i.added_by
    where i.status = 'queued' order by i.position, i.added_at`;
  const recent = await q<ItemRow[]>`
    select ${ITEM_COLUMNS(q)} from public.tv_queue i left join public.staff st on st.id = i.added_by
    where i.status in ('played', 'skipped', 'failed') order by i.ended_at desc limit ${RECENT}`;
  const requests = await q<
    { id: string; created_at: Date; video_id: string; title: string; channel: string | null; duration_s: number | null; table_name: string | null }[]
  >`
    select r.id, r.created_at, r.video_id, r.title, r.channel, r.duration_s, t.name as table_name
    from public.song_requests r left join public.tables t on t.id = r.table_id
    where r.status = 'pending' and r.created_at > now() - make_interval(mins => ${REQUEST_LAPSE_MIN})
    order by r.created_at, r.id`;
  const [current] = s.now_item_id
    ? await q<ItemRow[]>`
        select ${ITEM_COLUMNS(q)} from public.tv_queue i left join public.staff st on st.id = i.added_by
        where i.id = ${s.now_item_id}`
    : [];

  const playhead = { positionS: s.now_position_s, positionAt: iso(s.now_position_at) };
  let now: TvDTO["now"] = null;
  if (s.mode === "queue" && current) {
    now = {
      videoId: current.video_id,
      title: current.title,
      channel: current.channel,
      durationS: current.duration_s ?? s.now_duration_s,
      itemId: current.id,
      addedByName: current.added_by_name,
      ...playhead,
    };
  } else if (s.mode === "house" && s.now_video_id) {
    now = {
      videoId: s.now_video_id,
      title: s.now_title,
      channel: s.now_channel,
      durationS: s.now_duration_s,
      itemId: null,
      addedByName: null,
      ...playhead,
    };
  }

  return {
    serverNow: s.server_now.toISOString(),
    mode: s.mode,
    now,
    paused: s.paused,
    volume: s.volume,
    queue: queue.map(toItem),
    recent: recent.map(toItem),
    house: s.house_playlist_id ? { playlistId: s.house_playlist_id, title: s.house_title } : null,
    player: {
      deviceId: s.player_device_id,
      deviceLabel: s.device_label,
      online: s.online,
      lastSeenAt: iso(s.player_seen_at),
      error: s.player_device_id ? s.player_error : null,
    },
    searchEnabled: youtubeApiKey() !== null,
    requestsOpen: s.requests_open,
    requests: requests.map((r) => ({
      id: r.id,
      createdAt: r.created_at.toISOString(),
      videoId: r.video_id,
      title: r.title,
      channel: r.channel,
      durationS: r.duration_s,
      tableName: r.table_name,
    })),
  };
}

export function getTv(): Promise<TvDTO> {
  return tvDto(db());
}

// ---------------------------------------------------------------------------
// What the player sees
// ---------------------------------------------------------------------------

async function playerDto(q: Db): Promise<TvPlayerDTO> {
  const [s] = await q<(StateRow & { playhead_fresh: boolean })[]>`
    select *, coalesce(now_position_at > now() - make_interval(secs => ${RESUME_WINDOW_S}), false) as playhead_fresh
    from public.tv_state where id = 1`;
  if (!s) throw new AppError(500, "internal", "Music isn't set up in the database yet. The latest migration needs to run.");
  const upNext = await q<{ video_id: string; title: string; channel: string | null; duration_s: number | null }[]>`
    select video_id, title, channel, duration_s from public.tv_queue
    where status = 'queued' order by position, added_at limit ${UP_NEXT}`;
  const [{ n }] = await q<{ n: number }[]>`select count(*)::int as n from public.tv_queue where status = 'queued'`;
  const [item] = s.now_item_id
    ? await q<{ id: string; video_id: string; title: string; channel: string | null; duration_s: number | null }[]>`
        select id, video_id, title, channel, duration_s from public.tv_queue where id = ${s.now_item_id}`
    : [];
  const track = (r: { video_id: string; title: string; channel: string | null; duration_s: number | null }): TvTrackDTO => ({
    videoId: r.video_id,
    title: r.title,
    channel: r.channel,
    durationS: r.duration_s,
  });

  return {
    playerDeviceId: s.player_device_id,
    mode: s.mode,
    item: s.mode === "queue" && item ? { id: item.id, ...track(item) } : null,
    startAtS: s.mode === "queue" && s.playhead_fresh && s.now_position_s ? s.now_position_s : 0,
    house: s.house_playlist_id ? { playlistId: s.house_playlist_id, index: s.house_index } : null,
    upNext: upNext.map(track),
    queuedCount: n,
    paused: s.paused,
    volume: s.volume,
    skipSeq: s.skip_seq,
  };
}

export function getPlayer(): Promise<TvPlayerDTO> {
  return playerDto(db());
}

// ---------------------------------------------------------------------------
// Staff commands
// ---------------------------------------------------------------------------

export async function tvCommand(actor: Actor, cmd: TvCommand): Promise<TvDTO> {
  switch (cmd.op) {
    case "add":
      await add(actor, cmd.link, cmd.durationS ?? null);
      break;
    case "house":
      await setHouse(cmd.link);
      break;
    default:
      await withTx(async (tx) => {
        const s = await lockState(tx);
        await control(tx, s, cmd, actor);
      });
  }
  return tvDto(db());
}

async function add(actor: Actor, raw: string, durationS: number | null): Promise<void> {
  const parsed = parseYoutubeLink(raw);
  if (!parsed) throw badRequest("That isn't a YouTube link.");
  if (!parsed.videoId) throw badRequest("That's a playlist link. Use it as the house playlist instead.");
  const videoId = parsed.videoId;
  // Asked before taking the lock: YouTube can take a few seconds.
  const info = await youtube().video(videoId);
  if (!info) throw badRequest("YouTube doesn't have that video, or it's private.");

  await withTx(async (tx) => {
    const s = await lockState(tx);
    const track = { videoId, title: clean(info.title, 300) ?? videoId, channel: clean(info.channel, 200), durationS };
    await enqueue(tx, s, track, actor.staffId, "refuse");
  });
}

/**
 * Puts a track at the back of the queue and returns its queue entry. A track already waiting is
 * refused ("refuse", staff adding it twice) or that entry is returned ("reuse", a customer's
 * request for something already queued). Starts playing if nothing was.
 */
async function enqueue(
  tx: Tx,
  s: StateRow,
  t: { videoId: string; title: string; channel: string | null; durationS: number | null },
  addedBy: string,
  onDuplicate: "refuse" | "reuse",
): Promise<string> {
  const [{ n, dup }] = await tx<{ n: number; dup: string | null }[]>`
    select count(*)::int as n, (array_agg(id order by position) filter (where video_id = ${t.videoId}))[1]::text as dup
    from public.tv_queue where status = 'queued'`;
  if (dup) {
    if (onDuplicate === "reuse") return dup;
    throw conflict("That's already in the queue.");
  }
  if (n >= MAX_QUEUED) throw conflict(`The queue is full (${MAX_QUEUED} tracks). Take something off first.`);
  const [row] = await tx<{ id: string }[]>`
    insert into public.tv_queue (video_id, title, channel, duration_s, position, added_by)
    select ${t.videoId}, ${t.title}, ${t.channel}, ${t.durationS && t.durationS > 0 ? t.durationS : null},
      coalesce(max(position), 0) + 1, ${addedBy}
    from public.tv_queue
    returning id`;
  if (s.mode === "idle") await advance(tx, s);
  return row.id;
}

async function setHouse(raw: string | null): Promise<void> {
  if (raw === null) {
    await withTx(async (tx) => {
      const s = await lockState(tx);
      if (!s.house_playlist_id) return;
      // One statement: a row in house mode must always have a playlist.
      await tx`
        update public.tv_state set house_playlist_id = null, house_title = null, house_index = 0,
          mode = case when mode = 'house' then 'idle' else mode end,
          now_video_id = case when mode = 'house' then null else now_video_id end,
          now_title = case when mode = 'house' then null else now_title end,
          now_channel = case when mode = 'house' then null else now_channel end,
          now_duration_s = case when mode = 'house' then null else now_duration_s end,
          now_position_s = case when mode = 'house' then null else now_position_s end,
          now_position_at = case when mode = 'house' then null else now_position_at end
        where id = 1`;
      // Something waiting for the house track to end can play now.
      if (s.mode === "house") await advance(tx, { ...s, house_playlist_id: null, mode: "idle" });
    });
    return;
  }

  const parsed = parseYoutubeLink(raw);
  if (!parsed) throw badRequest("That isn't a YouTube link.");
  const listId = parsed.playlistId;
  if (!listId) throw badRequest("That's a single video. Copy the playlist's own link (it has list= in it).");
  if (isMixId(listId)) {
    throw badRequest("That's a YouTube Mix, which YouTube makes for each person. Save the songs to a playlist and use that.");
  }
  if (!isPlaylistId(listId)) throw badRequest("That playlist can't play here. Use a public or unlisted playlist.");
  const info = await youtube().playlist(listId);
  if (!info) throw badRequest("YouTube doesn't have that playlist, or it's private. Make it public or unlisted, then try again.");

  await withTx(async (tx) => {
    const s = await lockState(tx);
    await tx`
      update public.tv_state set house_playlist_id = ${listId}, house_title = ${clean(info.title, 300)}, house_index = 0
      where id = 1`;
    if (s.mode === "idle") {
      await advance(tx, { ...s, house_playlist_id: listId });
    } else if (s.mode === "house" && s.house_playlist_id !== listId) {
      // The player loads the new playlist and says which track it's on.
      await tx`
        update public.tv_state set now_video_id = null, now_title = null, now_channel = null, now_duration_s = null,
          now_position_s = null, now_position_at = null
        where id = 1`;
    }
  });
}

type Control = Exclude<TvCommand, { op: "add" } | { op: "house" }>;

async function control(tx: Tx, s: StateRow, cmd: Control, actor: Actor): Promise<void> {
  switch (cmd.op) {
    case "claim-player":
      // Counts as checked in: the app is open on this iPad right now. Any other player sees it's no
      // longer the one and stops.
      await tx`
        update public.tv_state set player_device_id = ${actor.deviceId}, player_seen_at = now(), player_error = null
        where id = 1`;
      return;
    case "release-player":
      if (s.player_device_id) {
        await tx`update public.tv_state set player_device_id = null, player_seen_at = null, player_error = null where id = 1`;
      }
      return;
    case "requests-open":
      if (s.requests_open !== cmd.open) await tx`update public.tv_state set requests_open = ${cmd.open} where id = 1`;
      return;
    case "approve-request":
    case "decline-request": {
      const [r] = await tx<
        { status: string; lapsed: boolean; video_id: string; title: string; channel: string | null; duration_s: number | null }[]
      >`
        select status, created_at <= now() - make_interval(mins => ${REQUEST_LAPSE_MIN}) as lapsed,
          video_id, title, channel, duration_s
        from public.song_requests where id = ${cmd.requestId} for update`;
      if (!r) throw notFound("That request isn't there any more.");
      if (r.status !== "pending") throw conflict("Someone has already dealt with that request.");
      if (cmd.op === "decline-request") {
        await tx`
          update public.song_requests set status = 'declined', decided_at = now(), decided_by = ${actor.staffId}
          where id = ${cmd.requestId}`;
        return;
      }
      if (r.lapsed) throw conflict("That request is over 3 hours old, so it has dropped off.");
      const track = { videoId: r.video_id, title: r.title, channel: r.channel, durationS: r.duration_s };
      const itemId = await enqueue(tx, s, track, actor.staffId, "reuse");
      await tx`
        update public.song_requests
        set status = 'approved', decided_at = now(), decided_by = ${actor.staffId}, queue_item_id = ${itemId}
        where id = ${cmd.requestId}`;
      return;
    }
    case "remove": {
      const [it] = await tx<{ status: TvItemStatus }[]>`select status from public.tv_queue where id = ${cmd.itemId} for update`;
      if (!it) throw notFound("That track isn't in the queue any more.");
      if (it.status === "queued") {
        await tx`update public.tv_queue set status = 'removed', ended_at = now() where id = ${cmd.itemId}`;
      } else if (it.status === "playing") {
        await skip(tx, s);
      }
      return;
    }
    case "play-next":
    case "play-now": {
      const [it] = await tx<{ status: TvItemStatus; first: boolean }[]>`
        select status, position = (select min(position) from public.tv_queue where status = 'queued') as first
        from public.tv_queue where id = ${cmd.itemId} for update`;
      if (!it) throw notFound("That track isn't in the queue any more.");
      if (it.status !== "queued") throw conflict("That track isn't waiting to play any more.");
      if (!it.first) {
        await tx`
          update public.tv_queue set position = (select min(position) - 1 from public.tv_queue where status = 'queued')
          where id = ${cmd.itemId}`;
      }
      if (cmd.op === "play-now") {
        if (s.mode === "idle") await advance(tx, s);
        else await skip(tx, s);
      }
      return;
    }
    case "skip":
      await skip(tx, s);
      return;
    case "pause":
      if (s.paused !== cmd.paused) await tx`update public.tv_state set paused = ${cmd.paused} where id = 1`;
      return;
    case "volume":
      if (s.volume !== cmd.volume) await tx`update public.tv_state set volume = ${cmd.volume} where id = 1`;
      return;
    case "clear": {
      const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from public.tv_queue where status = 'queued'`;
      if (n > 0) await tx`update public.tv_queue set status = 'removed', ended_at = now() where status = 'queued'`;
      return;
    }
  }
}

/**
 * Asks the player to skip. With no player connected, a queue track is skipped here instead, so
 * Skip still does what it says; there's nothing to skip on the house playlist without the player.
 */
async function skip(tx: Tx, s: StateRow): Promise<void> {
  if (s.mode === "idle") return;
  if (s.mode === "queue" && s.now_item_id && !(await playerOnline(tx))) {
    await finish(tx, s, s.now_item_id, "skipped", null);
    return;
  }
  await tx`update public.tv_state set skip_seq = skip_seq + 1 where id = 1`;
}

// ---------------------------------------------------------------------------
// Player commands
// ---------------------------------------------------------------------------

export async function playerCommand(device: PlayerDevice, cmd: PlayerCommand): Promise<TvPlayerDTO> {
  switch (cmd.op) {
    case "resume":
      await withTx(async (tx) => {
        const s = await lockState(tx);
        if (!isPlayer(s, device)) return;
        await touchPlayer(tx);
        // A queue track that was playing carries on (from its playhead); otherwise pick what's next.
        if (s.mode !== "queue") await advance(tx, s);
      });
      break;
    case "next":
      await withTx(async (tx) => {
        const s = await lockState(tx);
        if (!isPlayer(s, device)) return;
        await touchPlayer(tx);
        if (cmd.endedItemId) {
          const error = cmd.outcome === "failed" ? (clean(cmd.error, 300) ?? "YouTube couldn't play this video.") : null;
          await finish(tx, s, cmd.endedItemId, cmd.outcome, error);
        } else if (s.mode !== "queue") {
          await advance(tx, s);
        }
      });
      break;
    case "now-playing":
      await nowPlaying(device, cmd);
      break;
    case "heartbeat":
      await heartbeat(device, cmd);
      break;
  }
  return playerDto(db());
}

async function nowPlaying(device: PlayerDevice, cmd: Extract<PlayerCommand, { op: "now-playing" }>): Promise<void> {
  let title = clean(cmd.title, 300);
  let channel = clean(cmd.channel, 200);
  if (!title) {
    // The player didn't say. Best effort: a house track without a title still plays.
    const info = await youtube()
      .video(cmd.videoId)
      .catch(() => null);
    title = clean(info?.title, 300);
    channel = channel ?? clean(info?.channel, 200);
  }
  await withTx(async (tx) => {
    const s = await lockState(tx);
    if (!isPlayer(s, device)) return;
    await touchPlayer(tx);
    if (s.mode !== "house") return;
    await tx`
      update public.tv_state set now_video_id = ${cmd.videoId}, now_title = ${title}, now_channel = ${channel},
        now_duration_s = null, now_position_s = 0, now_position_at = now(),
        house_index = ${cmd.houseIndex ?? s.house_index}
      where id = 1`;
  });
}

async function heartbeat(device: PlayerDevice, cmd: Extract<PlayerCommand, { op: "heartbeat" }>): Promise<void> {
  const pos = cmd.positionS === null ? null : Math.round(cmd.positionS);
  const dur = cmd.durationS === null || cmd.durationS < 1 ? null : Math.round(cmd.durationS);
  // One statement, no lock: it only touches the playhead, last-seen and the player's own error.
  // From an iPad that isn't the player it matches nothing.
  await db()`
    update public.tv_state set
      player_seen_at = now(),
      now_position_s = case when mode = 'idle' then null else ${pos}::int end,
      now_position_at = case when mode = 'idle' or ${pos}::int is null then null else now() end,
      now_duration_s = case when mode = 'idle' then null else coalesce(${dur}::int, now_duration_s) end,
      player_error = ${clean(cmd.error, 300)}
    where id = 1 and player_device_id = ${device.id}`;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const searchUnavailable = () =>
  new AppError(503, "search_unavailable", "Search isn't available right now. Paste a YouTube link instead.");

function isTrack(v: unknown): v is TvTrackDTO {
  if (typeof v !== "object" || v === null) return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.videoId === "string" &&
    typeof t.title === "string" &&
    (t.channel === null || typeof t.channel === "string") &&
    (t.durationS === null || typeof t.durationS === "number")
  );
}

/** What is remembered for a search made in the last SEARCH_TTL, or null. */
async function cachedSearch(cacheKey: string): Promise<TvTrackDTO[] | null> {
  const [row] = await db()<{ results: unknown }[]>`
    select results from public.youtube_search_cache
    where key = ${cacheKey} and fetched_at > now() - ${SEARCH_TTL}::interval`;
  if (!row || !Array.isArray(row.results)) return null;
  const tracks = row.results.filter(isTrack).map((t) => ({
    videoId: t.videoId,
    title: t.title,
    channel: t.channel,
    durationS: t.durationS,
  }));
  // Nothing usable in the row is the same as no row: ask YouTube.
  return tracks.length > 0 ? tracks : null;
}

/**
 * Remembers an answer and empties every expired row. Best effort: YouTube has already answered.
 * An answer with nothing in it isn't kept: a week of "no results" for something YouTube may find
 * tomorrow would be worse than asking again.
 */
async function rememberSearch(cacheKey: string, results: TvTrackDTO[]): Promise<void> {
  if (results.length === 0) return;
  try {
    await db()`
      insert into public.youtube_search_cache (key, results, fetched_at)
      values (${cacheKey}, ${JSON.stringify(results)}::text::jsonb, now())
      on conflict (key) do update set results = excluded.results, fetched_at = now()`;
    // The app can't delete rows, so an expired one is emptied instead. It is never served: its
    // fetched_at is old.
    await db()`
      update public.youtube_search_cache set results = '[]'::jsonb
      where fetched_at < now() - ${SEARCH_TTL}::interval and results <> '[]'::jsonb`;
  } catch (e) {
    console.warn("[youtube] couldn't keep a search answer:", e instanceof Error ? e.message : e);
  }
}

/**
 * Embeddable videos for `q`. A search made in the last 7 days is answered from the database, for
 * staff and customers alike, and spends nothing (the words themselves aren't stored, only a hash).
 * `customer`: the search came from a QR page, so it spends the customers' share. `phone` and
 * `source` are the keyed hashes from `customerPhone` and `customerSource`.
 */
export async function searchTv(raw: string, customer?: { phone: string; source: string }): Promise<TvTrackDTO[]> {
  const key = youtubeApiKey();
  if (!key) {
    throw customer ? searchUnavailable() : new AppError(503, "youtube_not_configured", "Search isn't set up. Paste links from the YouTube app instead.");
  }
  const q = clean(raw, 100);
  if (!q || q.length < 2) throw badRequest("Type at least two letters to search.");
  const cacheKey = createHash("sha256").update(q.toLowerCase()).digest("hex");
  const hit = await cachedSearch(cacheKey);
  if (hit) return hit;

  if (customer) await spendCustomerSearch(customer);
  let results: TvTrackDTO[];
  try {
    results = await youtube().search(q, key);
  } catch (e) {
    // Customers get one message for "no search right now", whatever the reason.
    if (customer && e instanceof AppError && e.status === 503) throw searchUnavailable();
    throw e;
  }
  await rememberSearch(cacheKey, results);
  return results;
}

/** Counts a customer search against the phone's, the address's and the day's share, or refuses it. */
async function spendCustomerSearch(who: { phone: string; source: string }): Promise<void> {
  const outcome = await withTx(async (tx) => {
    // One at a time, so a burst can't all pass the count before any is recorded.
    await tx`select pg_advisory_xact_lock(hashtext(${"public-search"}))`;
    const [n] = await tx<{ day: number; phone: number; address: number }[]>`
      select count(*)::int as day,
        count(*) filter (
          where phone_hash = ${who.phone} and at > now() - make_interval(mins => ${CUSTOMER_SEARCHES_PER_PHONE.minutes})
        )::int as phone,
        count(*) filter (
          where source_hash = ${who.source} and at > now() - make_interval(mins => ${CUSTOMER_SEARCHES_PER_ADDRESS.minutes})
        )::int as address
      from public.public_searches where at > now() - interval '24 hours'`;
    if ((n?.phone ?? 0) >= CUSTOMER_SEARCHES_PER_PHONE.max) return "wait" as const;
    if ((n?.address ?? 0) >= CUSTOMER_SEARCHES_PER_ADDRESS.max) return "wait" as const;
    if ((n?.day ?? 0) >= CUSTOMER_SEARCHES_PER_DAY) return "day" as const;
    await tx`insert into public.public_searches (source_hash, phone_hash) values (${who.source}, ${who.phone})`;
    return "ok" as const;
  });
  if (outcome === "wait") throw tooMany("Too many searches. Try again in a few minutes.");
  if (outcome === "day") throw searchUnavailable();
}

/** The music as a customer's phone sees it: no queue, no names, nothing about staff. */
export async function publicMusic(q: Db = db()): Promise<PublicMusicDTO> {
  const [s] = await q<
    {
      requests_open: boolean;
      playing: boolean;
      now_video_id: string | null;
      now_title: string | null;
      now_channel: string | null;
      searches: number;
    }[]
  >`
    select requests_open,
      coalesce(player_device_id is not null and player_seen_at > now() - make_interval(secs => ${ONLINE_S}), false)
        and mode <> 'idle' and not paused as playing,
      now_video_id, now_title, now_channel,
      (select count(*)::int from public.public_searches where at > now() - interval '24 hours') as searches
    from public.tv_state where id = 1`;
  if (!s) return { requestsOpen: false, searchEnabled: false, nowPlaying: null };
  return {
    requestsOpen: s.requests_open,
    searchEnabled: youtubeApiKey() !== null && s.searches < CUSTOMER_SEARCHES_PER_DAY,
    nowPlaying:
      s.playing && s.now_video_id && s.now_title ? { videoId: s.now_video_id, title: s.now_title, channel: s.now_channel } : null,
  };
}
