/**
 * YouTube ids and links. Pure (no I/O), so the server, the Music screen and the player all read a
 * pasted link the same way.
 */

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
/** A bare playlist id typed or pasted on its own (a bare video id is 11 characters, so no clash). */
const BARE_PLAYLIST_RE = /^(PL|OLAK5uy_|UU|FL|OL)[A-Za-z0-9_-]{10,62}$/;

const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
  "youtu.be",
]);

/** Path prefixes whose next segment is the video id: /shorts/ID, /embed/ID, /live/ID, /v/ID. */
const ID_PATHS = ["shorts", "embed", "live", "v"];

export const isVideoId = (s: string): boolean => VIDEO_ID_RE.test(s);

/** A playlist id the player can load. Mixes (RD…) are generated per viewer, and WL/LL are private. */
export const isPlaylistId = (s: string): boolean => PLAYLIST_ID_RE.test(s) && !s.startsWith("RD");

/** A Mix ("RD…"): YouTube builds it per viewer, so it can't be the house playlist. */
export const isMixId = (s: string): boolean => /^RD[A-Za-z0-9_-]+$/.test(s);

export interface YoutubeLink {
  videoId: string | null;
  /** Any `list=` on the link, Mixes included (check `isPlaylistId` before using it as one). */
  playlistId: string | null;
}

/**
 * Reads a YouTube link, or a bare video or playlist id. null when it is neither.
 * Understands watch?v=, youtu.be/, /shorts/, /embed/, /live/, /v/, /playlist?list= and
 * music.youtube.com links. A link with both (a song inside a playlist) gives both.
 */
export function parseYoutubeLink(input: string): YoutubeLink | null {
  const s = input.trim();
  if (!s) return null;
  if (isVideoId(s)) return { videoId: s, playlistId: null };
  if (BARE_PLAYLIST_RE.test(s)) return { videoId: null, playlistId: s };

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) return null;

  const segments = url.pathname.split("/").filter(Boolean);
  let videoId: string | null = null;
  if (host === "youtu.be") {
    videoId = segments[0] ?? null;
  } else if (segments[0] === "watch") {
    videoId = url.searchParams.get("v");
  } else if (segments.length >= 2 && ID_PATHS.includes(segments[0])) {
    videoId = segments[1];
  }
  if (videoId !== null && !isVideoId(videoId)) videoId = null;

  const list = url.searchParams.get("list");
  const playlistId = list && /^[A-Za-z0-9_-]{2,64}$/.test(list) ? list : null;

  if (!videoId && !playlistId) return null;
  return { videoId, playlistId };
}

/** A 320 × 180 still. Works for every public video, no key needed. */
export const thumbnailUrl = (videoId: string): string => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

export const watchUrl = (videoId: string): string => `https://www.youtube.com/watch?v=${videoId}`;

export const playlistUrl = (playlistId: string): string => `https://www.youtube.com/playlist?list=${playlistId}`;

/** "PT1H2M3S" → 3723. null for anything else. "P0D" (a live stream) → 0. */
export function parseIsoDuration(iso: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso);
  if (!m || iso === "P" || iso.endsWith("T")) return null;
  const [, d, h, min, sec] = m.map((v) => (v === undefined ? 0 : Number(v)));
  return d * 86400 + h * 3600 + min * 60 + sec;
}

/** 187 → "3:07", 3723 → "1:02:03". */
export function formatDuration(totalSeconds: number): string {
  const t = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * What to tell staff for an IFrame Player API `onError` code. The player sends this as the `error`
 * of a failed track, and it shows next to that track in Recently played.
 */
export function playerErrorMessage(code: number): string {
  switch (code) {
    case 2:
      return "YouTube didn't accept that video id.";
    case 5:
      return "This iPad couldn't play this video.";
    case 100:
      return "The video was removed or made private.";
    case 101:
    case 150:
      return "The owner doesn't let this video play outside YouTube.";
    case 153:
      return "YouTube refused the player (the page sent no referrer).";
    default:
      return `YouTube couldn't play this video (error ${code}).`;
  }
}

/** Search titles come HTML-escaped from the Data API ("Rock &amp; Roll"). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (whole, code: string) => {
    const c = code.toLowerCase();
    if (c === "amp") return "&";
    if (c === "lt") return "<";
    if (c === "gt") return ">";
    if (c === "quot") return '"';
    if (c === "apos" || c === "#39") return "'";
    const n = c.startsWith("#x") ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
  });
}
