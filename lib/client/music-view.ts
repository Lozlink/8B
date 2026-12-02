import type { TvDTO, TvItemStatus, TvQueueItemDTO } from "@/lib/domain/types";
import { isMixId, isPlaylistId, parseYoutubeLink } from "@/lib/domain/youtube";

/** True when the playhead should be moving. */
export function isAdvancing(tv: TvDTO): boolean {
  return tv.mode !== "idle" && tv.now !== null && !tv.paused && tv.player.online;
}

/**
 * Where the playhead is now, in seconds, clamped to the track length. null when the player hasn't
 * reported a position yet.
 */
export function livePositionS(tv: TvDTO, localNowMs: number, offsetMs: number): number | null {
  const now = tv.now;
  if (!now || now.positionS === null) return null;
  let pos = now.positionS;
  if (isAdvancing(tv) && now.positionAt) {
    const at = Date.parse(now.positionAt);
    if (Number.isFinite(at)) pos += Math.max(0, (localNowMs + offsetMs - at) / 1000);
  }
  pos = Math.max(0, pos);
  if (now.durationS !== null && now.durationS > 0) pos = Math.min(pos, now.durationS);
  return pos;
}

/** 0–1, or null when the length is unknown. */
export function progressFraction(positionS: number | null, durationS: number | null): number | null {
  if (positionS === null || durationS === null || durationS <= 0) return null;
  return Math.min(1, Math.max(0, positionS / durationS));
}

export function nowAddedByLabel(tv: TvDTO): string | null {
  if (!tv.now) return null;
  if (tv.mode === "house" || tv.now.itemId === null) return "House playlist";
  return tv.now.addedByName ? `Added by ${tv.now.addedByName}` : "Added by staff";
}

export type PlayerState =
  | { kind: "none" }
  | { kind: "here" }
  | { kind: "other"; label: string; online: boolean };

/** Which iPad plays the music, from this iPad's point of view. */
export function playerState(tv: TvDTO, myDeviceId: string | null): PlayerState {
  const p = tv.player;
  if (p.deviceId === null) return { kind: "none" };
  if (p.deviceId === myDeviceId) return { kind: "here" };
  return { kind: "other", label: p.deviceLabel ?? "another iPad", online: p.online };
}

export type RecentTone = "paid" | "neutral" | "void";

export function recentStatus(status: TvItemStatus): { label: string; tone: RecentTone } {
  switch (status) {
    case "played":
      return { label: "Played", tone: "paid" };
    case "failed":
      return { label: "Couldn't play", tone: "void" };
    default:
      return { label: "Skipped", tone: "neutral" };
  }
}

export type LinkIntent =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "video" }
  | { kind: "playlist" }
  | { kind: "both" }
  | { kind: "mix" };

/** What a pasted link can be used for. */
export function linkIntent(input: string): LinkIntent {
  if (!input.trim()) return { kind: "empty" };
  const p = parseYoutubeLink(input);
  if (!p) return { kind: "invalid" };
  const playlist = p.playlistId !== null && isPlaylistId(p.playlistId);
  const mix = p.playlistId !== null && isMixId(p.playlistId);
  if (p.videoId && playlist) return { kind: "both" };
  if (p.videoId) return { kind: "video" };
  if (playlist) return { kind: "playlist" };
  if (mix) return { kind: "mix" };
  return { kind: "invalid" };
}

/** Video ids that are waiting in the queue. */
export function queuedIds(queue: readonly TvQueueItemDTO[]): Set<string> {
  return new Set(queue.map((q) => q.videoId));
}

/** "just now", "2 min ago", "1 hr ago", "3 days ago". */
export function agoLabel(iso: string, nowMs: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const mins = Math.floor(Math.max(0, nowMs - t) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.floor(hrs / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/** Where a request came from. */
export function requestSourceLabel(tableName: string | null): string {
  const name = tableName?.trim();
  if (!name) return "No table";
  return /^table\b/i.test(name) ? name : `Table ${name}`;
}
