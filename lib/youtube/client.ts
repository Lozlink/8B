import "server-only";
import type { TvTrackDTO } from "@/lib/domain/types";
import { decodeEntities, parseIsoDuration, playlistUrl, watchUrl } from "@/lib/domain/youtube";
import { AppError } from "@/lib/server/errors";

/*
 * Everything the app asks YouTube, in one place.
 *
 *   oEmbed (no key, no quota): the title and channel of a video or playlist someone pasted. Checked
 *   on 1 Dec 2026: 200 with `title` and `author_name` for a public video and for a playlist (the
 *   playlist's own title), 404 for an id that doesn't exist. A private video, or one whose owner
 *   blocks embedding, answers 401 or 403.
 *
 *   Data API v3 (YOUTUBE_API_KEY): search. `search.list` costs 100 quota units and the free daily
 *   quota is 10,000, so about 100 searches a day; `videos.list` for the durations costs 1 more.
 *   `videoEmbeddable` and `videoSyndicated` keep out videos that won't play on the TV page.
 */

export interface OembedInfo {
  title: string;
  channel: string | null;
}

export interface YoutubeGateway {
  /** null when YouTube has no such public video. Throws a 400 AppError when it can't play here. */
  video(videoId: string): Promise<OembedInfo | null>;
  /** null when YouTube has no such public playlist. */
  playlist(playlistId: string): Promise<OembedInfo | null>;
  search(q: string, apiKey: string): Promise<TvTrackDTO[]>;
}

const TIMEOUT_MS = 6000;
const SEARCH_RESULTS = 12;

const youtubeDown = () =>
  new AppError(502, "youtube_error", "Couldn't reach YouTube. Check the internet connection and try again.");

async function fetchJson(url: string): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  } catch {
    throw youtubeDown();
  }
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const str = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
};

const field = (o: unknown, k: string): unknown =>
  o && typeof o === "object" && k in o ? (o as Record<string, unknown>)[k] : undefined;

async function oembed(url: string, what: "video" | "playlist"): Promise<OembedInfo | null> {
  const { status, body } = await fetchJson(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`);
  if (status === 404 || status === 400) return null;
  if (status === 401 || status === 403) {
    throw new AppError(
      400,
      "bad_request",
      what === "video"
        ? "That video is private, or its owner doesn't let it play outside YouTube."
        : "That playlist is private. Make it public or unlisted in YouTube, then try again.",
    );
  }
  if (status !== 200) throw youtubeDown();
  const title = str(field(body, "title"), 300);
  if (!title) return null;
  return { title, channel: str(field(body, "author_name"), 200) };
}

/** What a Data API refusal means for staff. */
function apiError(status: number, body: unknown): AppError {
  const errors = field(field(body, "error"), "errors");
  const reasons = Array.isArray(errors) ? errors.map((e) => field(e, "reason")).filter((r) => typeof r === "string") : [];
  if (reasons.some((r) => r === "quotaExceeded" || r === "dailyLimitExceeded" || r === "rateLimitExceeded")) {
    return new AppError(503, "youtube_quota", "YouTube search is used up for today. Paste links from the YouTube app instead.");
  }
  if (status === 400 || status === 403) {
    console.error("[youtube] search refused:", status, reasons.join(","));
    return new AppError(503, "youtube_not_configured", "YouTube search isn't working. Paste links from the YouTube app instead.");
  }
  return youtubeDown();
}

const realGateway: YoutubeGateway = {
  video: (videoId) => oembed(watchUrl(videoId), "video"),
  playlist: (playlistId) => oembed(playlistUrl(playlistId), "playlist"),

  async search(q, apiKey) {
    const params = new URLSearchParams({
      part: "snippet",
      type: "video",
      videoEmbeddable: "true",
      videoSyndicated: "true",
      maxResults: String(SEARCH_RESULTS),
      regionCode: "AU",
      q,
      key: apiKey,
    });
    const found = await fetchJson(`https://www.googleapis.com/youtube/v3/search?${params}`);
    if (found.status !== 200) throw apiError(found.status, found.body);
    const items = field(found.body, "items");
    const tracks: TvTrackDTO[] = [];
    for (const it of Array.isArray(items) ? items : []) {
      const videoId = field(field(it, "id"), "videoId");
      const snippet = field(it, "snippet");
      const title = str(field(snippet, "title"), 300);
      if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId) || !title) continue;
      const channel = str(field(snippet, "channelTitle"), 200);
      tracks.push({ videoId, title: decodeEntities(title), channel: channel ? decodeEntities(channel) : null, durationS: null });
    }
    if (tracks.length === 0) return tracks;

    // Durations are a nicety: if this call fails, the results still go back without them.
    const vparams = new URLSearchParams({ part: "contentDetails", id: tracks.map((t) => t.videoId).join(","), key: apiKey });
    try {
      const details = await fetchJson(`https://www.googleapis.com/youtube/v3/videos?${vparams}`);
      const vitems = field(details.body, "items");
      if (details.status === 200 && Array.isArray(vitems)) {
        const byId = new Map<string, number>();
        for (const v of vitems) {
          const id = field(v, "id");
          const iso = field(field(v, "contentDetails"), "duration");
          const s = typeof iso === "string" ? parseIsoDuration(iso) : null;
          if (typeof id === "string" && s !== null && s > 0) byId.set(id, s);
        }
        for (const t of tracks) t.durationS = byId.get(t.videoId) ?? null;
      }
    } catch {
      // keep the results without durations
    }
    return tracks;
  },
};

let gateway: YoutubeGateway = realGateway;

export function youtube(): YoutubeGateway {
  return gateway;
}

/** Tests: a stand-in for YouTube. Pass undefined to go back to the real one. */
export function setYoutubeGatewayForTests(g: YoutubeGateway | undefined): void {
  gateway = g ?? realGateway;
}
