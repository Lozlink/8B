import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import type { PublicMusicDTO, PublicRequestStatus, PublicSongRequestDTO } from "@/lib/domain/types";
import { parseYoutubeLink } from "@/lib/domain/youtube";
import { isPublicToken } from "@/lib/site/qr";
import { youtube } from "@/lib/youtube/client";
import { db, withTx } from "./db";
import { env } from "./env";
import { AppError, badRequest, conflict, notFound, tooMany } from "./errors";
import { REQUEST_LAPSE_MIN, publicMusic } from "./tv";

/*
 * Song requests from the QR codes customers scan (docs/MUSIC.md). Anyone on the internet can send
 * one, so: what arrives is checked here, each phone gets a few, each address gets a higher ceiling,
 * and the waiting list has a ceiling. A phone is told apart by a random id in a signed cookie
 * (lib/server/phone.ts), an address by its IP; only keyed hashes of either are stored. Nothing a
 * customer sends reaches the queue until staff approve it on the Music screen (lib/server/tv.ts,
 * "approve-request").
 *
 * Messages here are shown to customers as they are.
 */

/** Waiting at once, per phone. */
const PER_PHONE_WAITING = 3;
/** Sent in the last hour, per phone. */
const PER_PHONE_HOUR = 8;
/**
 * Per address, as a ceiling over the phones behind it. Phones on the venue Wi-Fi share an address,
 * so these are well above one phone's share. They are what stops a phone that keeps throwing its
 * cookie away from getting a fresh allowance each time.
 */
const PER_ADDRESS_WAITING = 24;
const PER_ADDRESS_HOUR = 60;
/** Waiting at once, from everyone. Far above a busy night; stops a flood filling the staff list. */
const WAITING_CEILING = 40;
/** How many of a phone's own requests it can look up at once. */
export const MAX_STATUS_IDS = 10;

const requestSchema = z.object({
  link: z.string().trim().min(1).max(500),
  durationS: z.number().int().min(0).max(86_400).optional(),
  table: z.string().max(64).optional(),
});

/** A keyed hash of the sender's address: enough to count their requests, useless for finding them. */
export function customerSource(ip: string | null): string {
  return createHmac("sha256", env().SESSION_SECRET)
    .update(`songs:${ip ?? "unknown"}`)
    .digest("hex");
}

/** The same for a phone's id (`phoneId()`), kept apart from the address hash by its prefix. */
export function customerPhone(id: string): string {
  return createHmac("sha256", env().SESSION_SECRET)
    .update(`phone:${id}`)
    .digest("hex");
}

const codeNotInUse = () => notFound("This code is no longer in use.");

interface StatusRow {
  id: string;
  video_id: string;
  title: string;
  channel: string | null;
  status: "pending" | "approved" | "declined";
  lapsed: boolean;
  item_status: string | null;
  ahead: number | null;
}

function toPublic(r: StatusRow): PublicSongRequestDTO {
  let status: PublicRequestStatus;
  if (r.status === "pending") status = r.lapsed ? "not_played" : "waiting";
  else if (r.status === "declined") status = "not_played";
  else if (r.item_status === "queued") status = "queued";
  else if (r.item_status === "playing") status = "playing";
  else if (r.item_status === "played") status = "played";
  else status = "not_played";
  return {
    id: r.id,
    videoId: r.video_id,
    title: r.title,
    channel: r.channel,
    status,
    ahead: status === "queued" ? (r.ahead ?? 0) : null,
  };
}

async function statusRows(ids: readonly string[]): Promise<StatusRow[]> {
  if (ids.length === 0) return [];
  // `ahead`: queued tracks in front of this one, plus the one playing now.
  return db()<StatusRow[]>`
    select r.id, r.video_id, r.title, r.channel, r.status,
      r.created_at <= now() - make_interval(mins => ${REQUEST_LAPSE_MIN}) as lapsed,
      q.status as item_status,
      case when q.status = 'queued' then (
        (select count(*) from public.tv_queue o
          where o.status = 'queued' and (o.position, o.added_at) < (q.position, q.added_at))
        + (select count(*) from public.tv_queue p where p.status = 'playing')
      )::int end as ahead
    from public.song_requests r
    left join public.tv_queue q on q.id = r.queue_item_id
    where r.id = any(${ids as string[]}::uuid[])
    order by r.created_at desc, r.id`;
}

/** The music, and where this phone's own requests are up to. Unknown or malformed ids are left out. */
export async function songsForPhone(rawIds: readonly string[]): Promise<{ music: PublicMusicDTO; requests: PublicSongRequestDTO[] }> {
  const ids = rawIds.filter((s) => z.uuid().safeParse(s).success).slice(0, MAX_STATUS_IDS);
  const [music, rows] = await Promise.all([publicMusic(), statusRows(ids)]);
  return { music, requests: rows.map(toPublic) };
}

/** Stores a customer's request for staff to look at. */
export async function createSongRequest(
  body: unknown,
  who: { phone: string; ip: string | null },
): Promise<PublicSongRequestDTO> {
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) throw badRequest("That didn't go through. Reload the page and try again.");
  const input = parsed.data;

  let tableId: string | null = null;
  if (input.table !== undefined) {
    if (!isPublicToken(input.table)) throw codeNotInUse();
    const [t] = await db()<{ id: string }[]>`select id from public.tables where public_token = ${input.table}`;
    if (!t) throw codeNotInUse();
    tableId = t.id;
  }

  const link = parseYoutubeLink(input.link);
  if (!link) throw badRequest("That doesn't look like a YouTube link.");
  if (!link.videoId) throw badRequest("That's a playlist link. Send a link to a single video.");
  const videoId = link.videoId;
  // Asked before any lock: YouTube can take a few seconds.
  const info = await youtube().video(videoId);
  if (!info) throw badRequest("Couldn't find that video on YouTube.");
  const title = info.title.slice(0, 300);
  const channel = info.channel ? info.channel.slice(0, 200) : null;
  const durationS = input.durationS && input.durationS > 0 ? input.durationS : null;
  const source = customerSource(who.ip);
  const phone = customerPhone(who.phone);

  const outcome = await withTx(async (tx) => {
    // One lock for every customer request. Requests are rare, and this way the phone's, the
    // address's and everyone's counts are all taken one request at a time, not all as the first.
    await tx`select pg_advisory_xact_lock(hashtext(${"songs"}))`;
    const [state] = await tx<{ requests_open: boolean }[]>`select requests_open from public.tv_state where id = 1`;
    if (!state?.requests_open) return "closed" as const;
    const [n] = await tx<
      { mine_waiting: number; mine_hour: number; here_waiting: number; here_hour: number; waiting: number; lined_up: boolean }[]
    >`
      select
        count(*) filter (where phone_hash = ${phone} and status = 'pending')::int as mine_waiting,
        count(*) filter (where phone_hash = ${phone} and created_at > now() - interval '1 hour')::int as mine_hour,
        count(*) filter (where source_hash = ${source} and status = 'pending')::int as here_waiting,
        count(*) filter (where source_hash = ${source} and created_at > now() - interval '1 hour')::int as here_hour,
        count(*) filter (where status = 'pending')::int as waiting,
        (bool_or(video_id = ${videoId} and status = 'pending')
          or exists (select 1 from public.tv_queue where video_id = ${videoId} and status in ('queued', 'playing'))) as lined_up
      from public.song_requests
      where created_at > now() - make_interval(mins => ${REQUEST_LAPSE_MIN})`;
    if (n?.lined_up) return "lined_up" as const;
    if ((n?.mine_waiting ?? 0) >= PER_PHONE_WAITING) return "mine_waiting" as const;
    if ((n?.mine_hour ?? 0) >= PER_PHONE_HOUR) return "mine_hour" as const;
    if ((n?.here_waiting ?? 0) >= PER_ADDRESS_WAITING) return "here_waiting" as const;
    if ((n?.here_hour ?? 0) >= PER_ADDRESS_HOUR) return "here_hour" as const;
    if ((n?.waiting ?? 0) >= WAITING_CEILING) return "full" as const;
    const [row] = await tx<{ id: string }[]>`
      insert into public.song_requests (video_id, title, channel, duration_s, table_id, source_hash, phone_hash)
      values (${videoId}, ${title}, ${channel}, ${durationS}, ${tableId}, ${source}, ${phone})
      returning id`;
    return { id: row.id };
  });

  if (outcome === "closed") throw new AppError(423, "requests_closed", "Song requests are closed right now.");
  if (outcome === "lined_up") throw conflict("That song has already been requested.");
  if (outcome === "mine_waiting") throw tooMany(`You already have ${PER_PHONE_WAITING} requests waiting.`);
  if (outcome === "mine_hour") throw tooMany("You've sent a lot of requests. Try again later.");
  if (outcome === "here_hour") throw tooMany("Too many requests from here right now. Try again later.");
  if (outcome === "full" || outcome === "here_waiting") throw tooMany("Too many requests are waiting. Try again soon.");
  const [row] = await statusRows([outcome.id]);
  return toPublic(row);
}
