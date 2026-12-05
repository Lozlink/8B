/**
 * Typed client for the public QR pages (no sign-in). THIS FILE IS THE CONTRACT between those pages
 * and app/api/public/**.
 *
 * Errors: every non-2xx answer has the body { error: { code, message } }, and `message` is written
 * for customers, safe to show as-is. Notable codes:
 *   404 not_found          — a table code that isn't (or is no longer) in use
 *   400 bad_request        — not a YouTube link, a video that can't play here, a query too short
 *   409 conflict           — that song is already waiting or queued
 *   423 requests_closed    — staff have switched requests off
 *   429 too_many_attempts  — this phone (or this address) has sent enough for now, or the list is full
 *   503 search_unavailable — search is off or used up for today: paste a link instead
 *   502 youtube_error      — YouTube didn't answer
 */
import type { PublicMusicDTO, PublicSongRequestDTO, PublicTableDTO, TvTrackDTO } from "@/lib/domain/types";

export class SongsApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "SongsApiError";
    this.status = status;
    this.code = code;
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      // Same-origin, so the browser keeps and sends the cookie that tells this phone from others.
      credentials: "same-origin",
      signal: controller.signal,
    });
    text = await res.text();
  } catch {
    throw new SongsApiError(0, "network", "Couldn't connect. Check your signal and try again.");
  } finally {
    clearTimeout(timer);
  }
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const e = json && typeof json === "object" && "error" in json ? (json as { error: unknown }).error : null;
    if (e && typeof e === "object" && "message" in e && "code" in e) {
      const { code, message } = e as { code: unknown; message: unknown };
      throw new SongsApiError(res.status, String(code), String(message));
    }
    throw new SongsApiError(res.status, "http_error", "Something went wrong. Try again.");
  }
  return json as T;
}

const enc = encodeURIComponent;

export const songsApi = {
  /** The table page: time and amount only. Poll every ~30 s while open. */
  table: (token: string) => call<PublicTableDTO>("GET", `/api/public/table/${enc(token)}`),

  /**
   * The music as customers see it, and where this phone's own requests are up to. `ids`: the
   * request ids this phone has sent (keep them in localStorage), at most 10; unknown ones are left
   * out. Poll every ~20 s while the page is open.
   */
  songs: (ids: readonly string[] = []) =>
    call<{ music: PublicMusicDTO; requests: PublicSongRequestDTO[] }>(
      "GET",
      `/api/public/songs${ids.length ? `?ids=${ids.slice(0, 10).map(enc).join(",")}` : ""}`,
    ),

  /** Up to 12 videos that will play here. Search on submit, never as-you-type. */
  search: (q: string) => call<{ results: TvTrackDTO[] }>("GET", `/api/public/songs/search?q=${enc(q)}`),

  /**
   * Sends a request for staff to approve. `link`: a YouTube link, or a search result's `videoId`.
   * `durationS`: from the search result. `table`: the table's token when sent from a table page.
   */
  request: (body: { link: string; durationS?: number | null; table?: string | null }) =>
    call<{ request: PublicSongRequestDTO }>("POST", "/api/public/songs", {
      link: body.link,
      durationS: body.durationS ?? undefined,
      table: body.table ?? undefined,
    }),
};
