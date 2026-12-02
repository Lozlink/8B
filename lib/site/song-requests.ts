import type { PublicRequestStatus, PublicSongRequestDTO } from "@/lib/domain/types";

/*
 * Small pure helpers for the QR pages (components/site/songs/**): which requests this phone has
 * sent, how a request's status reads, and the table clock. No I/O, so they can be tested.
 */

/** Where a phone remembers the requests it has sent. */
export const STORAGE_KEY = "8bl-song-requests";
/** The server looks up at most this many ids per call. */
export const MAX_STORED = 10;
/** Older than this, a request is no longer worth following. */
export const MAX_AGE_MS = 6 * 60 * 60 * 1000;

export interface StoredRequest {
  id: string;
  /** When this phone sent it (ms since epoch). */
  at: number;
}

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

const isStored = (v: unknown): v is StoredRequest =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { id?: unknown }).id === "string" &&
  (v as { id: string }).id.length > 0 &&
  (v as { id: string }).id.length <= 80 &&
  typeof (v as { at?: unknown }).at === "number" &&
  Number.isFinite((v as { at: number }).at);

/** Newest first, one entry per id, nothing older than 6 hours, at most 10. */
export function pruneStored(list: readonly StoredRequest[], now: number): StoredRequest[] {
  const seen = new Set<string>();
  return [...list]
    .filter((r) => now - r.at <= MAX_AGE_MS)
    .sort((a, b) => b.at - a.at)
    .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
    .slice(0, MAX_STORED);
}

/** Reads what was saved. Anything unreadable gives an empty list. */
export function parseStored(raw: string | null, now: number): StoredRequest[] {
  if (!raw) return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return [];
  }
  return Array.isArray(json) ? pruneStored(json.filter(isStored), now) : [];
}

export function addStored(list: readonly StoredRequest[], id: string, now: number): StoredRequest[] {
  return pruneStored([...list, { id, at: now }], now);
}

/** Storage can be missing or blocked (private tabs, strict settings): never throw. */
export function readStored(storage: StorageLike | null, now: number): StoredRequest[] {
  try {
    return parseStored(storage?.getItem(STORAGE_KEY) ?? null, now);
  } catch {
    return [];
  }
}

export function writeStored(storage: StorageLike | null, list: readonly StoredRequest[]): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Out of space or blocked: the requests still went through, only the memory of them is lost.
  }
}

/** The server's answers, in the order this phone sent them (newest first). */
export function sortByStored(requests: readonly PublicSongRequestDTO[], stored: readonly StoredRequest[]): PublicSongRequestDTO[] {
  const order = new Map(stored.map((r, i) => [r.id, i]));
  return [...requests].sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1));
}

/** Waiting or queued: asking for the same video again would only bounce. */
export const isOutstanding = (status: PublicRequestStatus): boolean => status === "waiting" || status === "queued";

export function isRequested(requests: readonly PublicSongRequestDTO[], videoId: string): boolean {
  return requests.some((r) => r.videoId === videoId && isOutstanding(r.status));
}

/** How a request's status reads to the person who sent it. */
export function statusLabel(status: PublicRequestStatus, ahead: number | null): string {
  switch (status) {
    case "waiting":
      return "Waiting for approval";
    case "queued":
      if (ahead === null) return "In the queue";
      return ahead <= 0 ? "Up next" : `${ahead} ${ahead === 1 ? "song" : "songs"} ahead`;
    case "playing":
      return "Playing now";
    case "played":
      return "Played";
    case "not_played":
      return "Not played";
  }
}

export type StatusTone = "wait" | "queued" | "now" | "done" | "off";

export const statusTone = (status: PublicRequestStatus): StatusTone =>
  ({ waiting: "wait", queued: "queued", playing: "now", played: "done", not_played: "off" })[status] as StatusTone;

/** Seconds on the clock now: what the server said, plus the time since this phone received it. */
export function liveElapsedS(elapsedS: number, receivedAt: number, now: number): number {
  return Math.max(0, Math.floor(elapsedS)) + Math.max(0, Math.floor((now - receivedAt) / 1000));
}

/** 3723 → "1:02:03", 125 → "0:02:05". */
export function formatClock(totalSeconds: number): string {
  const t = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(t / 3600);
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const s = String(t % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

/** 2450 → "$24.50". */
export function formatMoney(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100).toLocaleString("en-AU");
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

/** Spoken form of the clock for screen readers: "1 hour 2 minutes". */
export function spokenClock(totalSeconds: number): string {
  const t = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const parts = [];
  if (h) parts.push(`${h} ${h === 1 ? "hour" : "hours"}`);
  if (m || !h) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
  return parts.join(" ");
}

/** Something that was meant as a web address, so searching for it as words would be a waste. */
export function looksLikeLink(s: string): boolean {
  const t = s.trim();
  if (/\s/.test(t)) return false;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^www\./i.test(t) || /^[^/.]+\.[a-z]{2,}\//i.test(t);
}
