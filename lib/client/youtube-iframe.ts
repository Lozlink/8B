/**
 * Loads YouTube's IFrame Player API once and types the small part of it the TV page uses. Written
 * by hand so there is no extra dependency.
 */

export const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } as const;

export interface YTPlayer {
  loadVideoById(o: { videoId: string; startSeconds?: number }): void;
  loadPlaylist(o: { list: string; listType: "playlist"; index?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  nextVideo(): void;
  setVolume(v: number): void;
  unMute(): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  getVideoUrl(): string;
  getPlaylistIndex(): number;
  /** Undocumented, but present in practice. Feature-detect it. */
  getVideoData?: () => { title?: string; author?: string; video_id?: string };
  destroy(): void;
}

export interface YTPlayerOptions {
  width: string;
  height: string;
  playerVars: Record<string, string | number>;
  events: {
    onReady?: () => void;
    onStateChange?: (e: { data: number }) => void;
    onError?: (e: { data: number }) => void;
  };
}

export interface YTNamespace {
  Player: new (el: HTMLElement, opts: YTPlayerOptions) => YTPlayer;
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let loading: Promise<YTNamespace> | null = null;

/** Resolves with `YT` once the API is ready. Safe to call many times. */
export function loadYoutubeIframeApi(): Promise<YTNamespace> {
  if (loading) return loading;
  const p = new Promise<YTNamespace>((resolve, reject) => {
    if (window.YT?.Player) {
      resolve(window.YT);
      return;
    }
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error("YouTube player failed to initialise."));
    };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.async = true;
    s.onerror = () => reject(new Error("Couldn't reach YouTube."));
    document.head.appendChild(s);
  });
  // A failed load can be retried (the network may come back).
  loading = p;
  p.catch(() => {
    if (loading === p) loading = null;
  });
  return p;
}
