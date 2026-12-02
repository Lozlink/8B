/**
 * Runs the in-app player on the iPad chosen to play: fetches state, drives the YouTube player,
 * reports back. Plain class
 * (not hooks) because the pieces call each other in a loop (state → action → request → state) and
 * all of it lives outside React's render. What to do is decided in lib/client/tv-player-logic.ts.
 */

import { api } from "@/lib/client/api";
import { isNativeShell, postMusicState } from "@/lib/client/native-shell";
import {
  type Loaded,
  type TvAction,
  backoffMs,
  TAP_AFTER_RETURN_MS,
  heartbeatError,
  houseFailureMessage,
  needsTap,
  planApply,
  planEnded,
  planHouseTrackChange,
  planPlayerError,
  shouldRestartHouse,
  wholeSeconds,
} from "@/lib/client/tv-player-logic";
import { YT_STATE, type YTNamespace, type YTPlayer, loadYoutubeIframeApi } from "@/lib/client/youtube-iframe";
import type { TvPlayerDTO } from "@/lib/domain/types";
import { parseYoutubeLink, playerErrorMessage } from "@/lib/domain/youtube";

export interface PlayerUi {
  /** Playback needs a tap on the video itself (iOS won't start it otherwise). */
  tapNeeded(needed: boolean): void;
}

const HEARTBEAT_MS = 15_000;

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

export class PlayerController {
  private player: YTPlayer | null = null;
  private playerReady = false;
  private started = false;
  private afterReturn = false;
  /** The tap's resume call has been answered. Nothing is applied before. */
  private resumed = false;
  private resumePending = false;
  private disposed = false;

  private state: TvPlayerDTO | null = null;
  private loaded: Loaded = { kind: "none" };
  private appliedVolume: number | null = null;
  private appliedPaused: boolean | null = null;
  /** The skipSeq the TV has acted on. null until the first state sets the baseline. */
  private seenSkip: number | null = null;

  private busy = false;
  private refetching = false;
  private reqCounter = 0;
  private appliedReq = 0;
  private failures = 0;

  private lastEndedKey: string | null = null;
  private lastHouseVideoId: string | null = null;
  private houseErrors = 0;
  private houseFailure: string | null = null;
  private loadedAt: number | null = null;
  private playedSinceLoad = false;
  private tapNeeded = false;

  private wakeLock: WakeLockSentinel | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private onVisible = () => {
    if (document.visibilityState !== "visible" || !this.started) return;
    void this.acquireWakeLock();
    // Switching to Square or Sonos pauses the page. Pick the music back up unless staff paused it.
    if (this.playerReady && this.state && !this.state.paused && this.state.mode !== "idle") {
      safe(() => this.player?.playVideo());
      this.loadedAt = Date.now();
      this.playedSinceLoad = false;
      this.afterReturn = true;
    }
    void this.refetch();
  };
  /** A last heartbeat as the page goes, so a reload resumes at the right second. */
  private onPageHide = () => {
    if (!this.started) return;
    const body = JSON.stringify({ op: "heartbeat", ...this.heartbeatBody() });
    void fetch("/api/tv/player", {
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body,
    }).catch(() => undefined);
  };

  constructor(
    private readonly ui: PlayerUi,
    private readonly deviceId: string,
  ) {}

  /** This iPad became the player: create the YouTube player in `host`, then pick up where the server is. */
  activate(host: HTMLElement): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.resumePending = true;
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("pagehide", this.onPageHide);
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), HEARTBEAT_MS);
    this.tickTimer = setInterval(() => this.tick(), 1000);
    void this.acquireWakeLock();
    postMusicState({ active: true, shouldPlay: false }, { force: true });
    if (window.YT?.Player) this.createPlayer(window.YT, host);
    else this.createPlayerWhenLoaded(host);
    void this.refetch();
  }

  /** Stops the player and everything around it. Final: make a new controller to start again. */
  dispose(): void {
    const wasStarted = this.started && !this.disposed;
    this.disposed = true;
    if (wasStarted) postMusicState({ active: false, shouldPlay: false }, { force: true });
    clearInterval(this.heartbeatTimer);
    clearInterval(this.tickTimer);
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("pagehide", this.onPageHide);
    void this.wakeLock?.release().catch(() => undefined);
    safe(() => this.player?.destroy());
    this.player = null;
  }

  refetch = async (): Promise<void> => {
    if (this.disposed || !this.started) return;
    if (this.refetching) return;
    this.refetching = true;
    try {
      const resuming = this.resumePending;
      await this.call(
        () => (resuming ? api.tvPlayerResume() : api.tvPlayer()),
        (s) => {
          if (resuming) {
            this.resumePending = false;
            this.resumed = true;
            // Skips pressed while the start screen was up are old news.
            this.seenSkip = s.skipSeq;
          }
        },
      );
    } finally {
      this.refetching = false;
    }
  };

  // --- Requests ---------------------------------------------------------------

  /** One request. Answers that arrive after a newer one has been applied are dropped. */
  private async call(fn: () => Promise<TvPlayerDTO>, always?: (s: TvPlayerDTO) => void): Promise<TvPlayerDTO | null> {
    const id = ++this.reqCounter;
    try {
      const s = await fn();
      if (this.disposed) return null;
      this.failures = 0;
      always?.(s);
      if (id > this.appliedReq) {
        this.appliedReq = id;
        this.ingest(s);
      }
      return s;
    } catch (e) {
      this.handleError(e);
      return null;
    }
  }

  private handleError(e: unknown): void {
    if (this.disposed) return;
    // A blip: keep playing what's loaded. The next heartbeat or state change tries again.
    void e;
    this.failures += 1;
  }

  private heartbeatBody(): { positionS: number | null; durationS: number | null; error: string | null } {
    const p = this.playerReady ? this.player : null;
    return {
      positionS: p ? wholeSeconds(safe(() => p.getCurrentTime())) : null,
      durationS: p ? wholeSeconds(safe(() => p.getDuration())) : null,
      error: heartbeatError({ needsTap: this.tapNeeded, houseFailure: this.houseFailure }),
    };
  }

  private async heartbeat(): Promise<void> {
    if (this.disposed) return;
    await this.call(() => api.tvPlayerHeartbeat(this.heartbeatBody()));
  }

  /** Tells the server a track is done. One at a time; retried while the same track is still loaded. */
  private async sendNext(a: Extract<TvAction, { type: "next" }>): Promise<TvPlayerDTO | null> {
    if (this.busy) {
      // Dropped: let the next state show the skip again.
      if (a.outcome === "skipped" && this.state) this.seenSkip = Math.min(this.seenSkip ?? Infinity, this.state.skipSeq - 1);
      return null;
    }
    this.busy = true;
    const key = this.loadedKey();
    let s: TvPlayerDTO | null;
    try {
      s = await this.call(() => api.tvPlayerNext(a.endedItemId, a.outcome, a.error));
    } finally {
      this.busy = false;
    }
    if (!s && !this.disposed && key === this.loadedKey()) {
      setTimeout(() => void this.sendNext(a), backoffMs(Math.max(1, this.failures)));
    }
    return s;
  }

  // --- Applying state -----------------------------------------------------------

  private ingest(s: TvPlayerDTO): void {
    this.state = s;
    if (this.seenSkip === null) this.seenSkip = s.skipSeq;
    const mine = s.playerDeviceId === this.deviceId;
    postMusicState({ active: mine, shouldPlay: mine && s.mode !== "idle" && !s.paused });
    if (!mine) {
      // Another iPad has taken over (the server ignores us now): go quiet until we're asked again.
      if (this.loaded.kind !== "none") safe(() => this.player?.stopVideo());
      this.loaded = { kind: "none" };
      this.loadedAt = null;
      this.appliedPaused = null;
      return;
    }
    this.apply();
  }

  private apply(): void {
    const s = this.state;
    if (!s) return;
    const plan = planApply(s, {
      ready: this.playerReady && this.resumed,
      loaded: this.loaded,
      appliedVolume: this.appliedVolume,
      appliedPaused: this.appliedPaused,
      seenSkipSeq: this.seenSkip ?? s.skipSeq,
    });
    this.seenSkip = plan.seenSkipSeq;
    for (const a of plan.actions) this.exec(a);
  }

  private exec(a: TvAction): void {
    const p = this.player;
    if (!p) return;
    switch (a.type) {
      case "set-volume":
        safe(() => p.setVolume(a.volume));
        this.appliedVolume = a.volume;
        break;
      case "pause":
        safe(() => p.pauseVideo());
        this.appliedPaused = true;
        break;
      case "play":
        safe(() => p.playVideo());
        this.appliedPaused = false;
        break;
      case "stop":
        safe(() => p.stopVideo());
        this.markLoaded({ kind: "idle" });
        this.loadedAt = null;
        break;
      case "load-video":
        this.markLoaded({ kind: "queue", itemId: a.itemId });
        safe(() => p.loadVideoById({ videoId: a.videoId, startSeconds: a.startAtS }));
        break;
      case "load-playlist":
        this.markLoaded({ kind: "house", playlistId: a.playlistId });
        safe(() => p.loadPlaylist({ list: a.playlistId, listType: "playlist", index: a.index }));
        break;
      case "next":
        void this.sendNext(a);
        break;
      case "next-video":
        safe(() => p.nextVideo());
        break;
    }
  }

  private markLoaded(l: Loaded): void {
    this.loaded = l;
    this.loadedAt = Date.now();
    this.playedSinceLoad = false;
    this.afterReturn = false;
    this.lastEndedKey = null;
    this.lastHouseVideoId = null;
    if (l.kind !== "house") this.houseErrors = 0;
    if (l.kind === "queue") this.houseFailure = null;
  }

  private loadedKey(): string {
    const l = this.loaded;
    return l.kind === "queue" ? `q:${l.itemId}` : l.kind === "house" ? `h:${l.playlistId}` : l.kind;
  }

  // --- Player ---------------------------------------------------------------------

  private createPlayerWhenLoaded(host: HTMLElement): void {
    loadYoutubeIframeApi().then(
      (YT) => {
        if (!this.disposed) this.createPlayer(YT, host);
      },
      () => {
        // Couldn't reach YouTube: say so and try again.
        setTimeout(() => !this.disposed && this.createPlayerWhenLoaded(host), 5000);
      },
    );
  }

  private createPlayer(YT: YTNamespace, host: HTMLElement): void {
    // The API swaps this element for the iframe, so React never owns it.
    const el = document.createElement("div");
    host.replaceChildren(el);
    this.player = new YT.Player(el, {
      width: "100%",
      height: "100%",
      playerVars: {
        autoplay: 1,
        controls: 0,
        disablekb: 1,
        rel: 0,
        iv_load_policy: 3,
        playsinline: 1,
        fs: 0,
        origin: window.location.origin,
      },
      events: {
        onReady: () => {
          this.playerReady = true;
          this.apply();
        },
        onStateChange: (e) => this.onStateChange(e.data),
        onError: (e) => this.onError(e.data),
      },
    });
  }

  private currentVideoId(): string | null {
    const url = safe(() => this.player?.getVideoUrl());
    return url ? (parseYoutubeLink(url)?.videoId ?? null) : null;
  }

  private videoData(): { title: string | null; channel: string | null } {
    const d = safe(() => this.player?.getVideoData?.());
    return { title: d?.title || null, channel: d?.author || null };
  }

  private onStateChange(code: number): void {
    if (code === YT_STATE.PLAYING) {
      this.playedSinceLoad = true;
      this.afterReturn = false;
      if (this.tapNeeded) {
        this.setTapNeeded(false);
        void this.heartbeat();
      }
      // A paused TV that autoplayed anyway (a load starts playing).
      if (this.state?.paused) safe(() => this.player?.pauseVideo());
      this.detectHouseChange();
    } else if (code === YT_STATE.BUFFERING) {
      this.detectHouseChange();
    } else if (code === YT_STATE.ENDED) {
      void this.handleEnded();
    }
  }

  private detectHouseChange(): void {
    if (this.busy) return;
    const vid = this.currentVideoId();
    const change = planHouseTrackChange(this.loaded, this.lastHouseVideoId, vid, this.state?.queuedCount ?? 0);
    if (!change) return;
    this.lastHouseVideoId = vid;
    if (change.type === "queue-takes-over") {
      void this.sendNext({ type: "next", endedItemId: null, outcome: "played" });
    } else {
      const d = this.videoData();
      const p = this.player;
      void this.call(() =>
        api.tvPlayerNowPlaying({
          videoId: change.videoId,
          title: d.title,
          channel: d.channel,
          houseIndex: p ? safe(() => p.getPlaylistIndex()) : null,
        }),
      );
    }
  }

  private async handleEnded(): Promise<void> {
    if (this.busy) return;
    const plan = planEnded(this.loaded, this.lastEndedKey, this.currentVideoId());
    if (!plan || plan.action.type !== "next") return;
    this.lastEndedKey = plan.key;
    const wasHouse = this.loaded.kind === "house";
    const s = await this.sendNext(plan.action);
    if (!s || !wasHouse) return;
    // End of the playlist: YouTube stops on ENDED instead of moving on, so start it again.
    setTimeout(() => {
      const st = this.state;
      const p = this.player;
      if (this.disposed || !st?.house || !p) return;
      if (shouldRestartHouse(st, safe(() => p.getPlayerState()) === YT_STATE.ENDED)) {
        this.markLoaded({ kind: "house", playlistId: st.house.playlistId });
        safe(() => p.loadPlaylist({ list: st.house!.playlistId, listType: "playlist", index: 0 }));
      }
    }, 1500);
  }

  private onError(code: number): void {
    const plan = planPlayerError(this.loaded, code, this.houseErrors);
    if (!plan) return;
    if (plan.type === "fail-queue-item") {
      void this.sendNext({ type: "next", endedItemId: plan.itemId, outcome: "failed", error: playerErrorMessage(code) });
    } else if (plan.type === "skip-house-track") {
      this.houseErrors = plan.errors;
      const key = this.loadedKey();
      setTimeout(() => {
        if (!this.disposed && key === this.loadedKey()) safe(() => this.player?.nextVideo());
      }, plan.delayMs);
    } else {
      this.houseErrors = plan.errors;
      this.houseFailure = houseFailureMessage(playerErrorMessage(code));
      safe(() => this.player?.stopVideo());
      void this.heartbeat();
    }
  }

  // --- Housekeeping -----------------------------------------------------------------

  private tick(): void {
    const needed = needsTap({
      now: Date.now(),
      loadedAt: this.loadedAt,
      playing: this.playedSinceLoad,
      paused: this.state?.paused ?? false,
      mode: this.state?.mode ?? "idle",
      afterMs: this.afterReturn ? TAP_AFTER_RETURN_MS : undefined,
    });
    if (needed !== this.tapNeeded) {
      this.setTapNeeded(needed);
      void this.heartbeat();
    }
  }

  private setTapNeeded(v: boolean): void {
    this.tapNeeded = v;
    this.ui.tapNeeded(v);
  }

  private async acquireWakeLock(): Promise<void> {
    // The native wrapper keeps the screen awake itself.
    if (isNativeShell()) return;
    if (!("wakeLock" in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      // Not allowed or not supported: the screen may dim, nothing else.
    }
  }
}
