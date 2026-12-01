/**
 * What the TV page should do, as pure functions: server state + what the local player is doing in,
 * actions out. The component only carries the actions out, so the rules (the part most likely to be
 * wrong) can be tested without a browser or a YouTube player.
 */

import type { TvPlayerDTO } from "@/lib/domain/types";

/** What the local player has been told to load. "none" = nothing yet, "idle" = stopped on purpose. */
export type Loaded =
  | { kind: "none" }
  | { kind: "idle" }
  | { kind: "queue"; itemId: string }
  | { kind: "house"; playlistId: string };

export type TvAction =
  | { type: "set-volume"; volume: number }
  | { type: "pause" }
  | { type: "play" }
  | { type: "stop" }
  | { type: "load-video"; itemId: string; videoId: string; startAtS: number }
  | { type: "load-playlist"; playlistId: string; index: number }
  /** `tvPlayerNext`. endedItemId null = a house track, or asking what is queued. */
  | { type: "next"; endedItemId: string | null; outcome: "played" | "skipped" | "failed"; error?: string }
  /** The house playlist's own next track. */
  | { type: "next-video" };

export interface ApplyContext {
  /** The tap has happened and the player exists. Nothing is applied before. */
  ready: boolean;
  loaded: Loaded;
  /** What was last sent to the player; null = never. Avoids re-sending the same volume or pause. */
  appliedVolume: number | null;
  appliedPaused: boolean | null;
  /** Highest skipSeq already acted on (or the baseline from the first state). */
  seenSkipSeq: number;
}

export interface ApplyPlan {
  actions: TvAction[];
  seenSkipSeq: number;
}

/** Works out what to do about a fresh server state. Run after every fetch and every POST answer. */
export function planApply(state: TvPlayerDTO, ctx: ApplyContext): ApplyPlan {
  // A skip older than the baseline never applies, and nothing is touched before the tap.
  if (!ctx.ready) return { actions: [], seenSkipSeq: ctx.seenSkipSeq };

  const actions: TvAction[] = [];
  if (ctx.appliedVolume !== state.volume) actions.push({ type: "set-volume", volume: state.volume });

  const mode = state.mode === "house" && !state.house ? "idle" : state.mode;
  const skipped = state.skipSeq > ctx.seenSkipSeq;
  const seenSkipSeq = Math.max(ctx.seenSkipSeq, state.skipSeq);

  if (mode === "idle") {
    if (ctx.loaded.kind !== "idle") actions.push({ type: "stop" });
  } else if (mode === "queue" && state.item) {
    const item = state.item;
    const isLoaded = ctx.loaded.kind === "queue" && ctx.loaded.itemId === item.id;
    if (skipped && isLoaded) {
      // The server still shows this item until the TV says it's done, so skip it by id. If it shows
      // a different item, the server already skipped for us (no TV was checking in): just load it.
      actions.push({ type: "next", endedItemId: item.id, outcome: "skipped" });
    } else if (!isLoaded) {
      actions.push({ type: "load-video", itemId: item.id, videoId: item.videoId, startAtS: state.startAtS });
    }
  } else if (mode === "house" && state.house) {
    const house = state.house;
    const alreadyThere = ctx.loaded.kind === "house" && ctx.loaded.playlistId === house.playlistId;
    if (skipped && alreadyThere) {
      actions.push(state.queuedCount > 0 ? { type: "next", endedItemId: null, outcome: "skipped" } : { type: "next-video" });
    } else if (!alreadyThere) {
      // A queue item waiting while another source plays is not loaded over it: only an empty
      // queue, or a skip, starts something new.
      actions.push({ type: "load-playlist", playlistId: house.playlistId, index: house.index });
    }
  }

  // loadVideoById and loadPlaylist start playing, so a paused TV must be told again after a load.
  const loads = actions.some((a) => a.type === "load-video" || a.type === "load-playlist");
  if (mode !== "idle" && (loads || ctx.appliedPaused !== state.paused)) {
    actions.push({ type: state.paused ? "pause" : "play" });
  }
  return { actions, seenSkipSeq };
}

/** The player reached ENDED. Null when it should be ignored (a repeat, or nothing loaded). */
export function planEnded(loaded: Loaded, lastEndedKey: string | null, houseVideoId: string | null): { action: TvAction; key: string } | null {
  if (loaded.kind === "queue") {
    const key = `q:${loaded.itemId}`;
    return key === lastEndedKey ? null : { key, action: { type: "next", endedItemId: loaded.itemId, outcome: "played" } };
  }
  if (loaded.kind === "house") {
    const key = `h:${loaded.playlistId}:${houseVideoId ?? ""}`;
    return key === lastEndedKey ? null : { key, action: { type: "next", endedItemId: null, outcome: "played" } };
  }
  return null;
}

/**
 * After a house track ended and the server answered: true when the playlist should start again
 * from the top (the server still says house, the queue is empty), as it does at the end of a list.
 */
export function shouldRestartHouse(answer: TvPlayerDTO, playerStillEnded: boolean): boolean {
  return answer.mode === "house" && answer.queuedCount === 0 && playerStillEnded;
}

export type HouseChange = { type: "queue-takes-over" } | { type: "report"; videoId: string } | null;

/**
 * In playlist mode YouTube moves on by itself. A different video id than the last one seen is a
 * new house track: hand over to the queue if something is waiting, otherwise tell the server.
 */
export function planHouseTrackChange(loaded: Loaded, lastHouseVideoId: string | null, videoId: string | null, queuedCount: number): HouseChange {
  if (loaded.kind !== "house" || !videoId || videoId === lastHouseVideoId) return null;
  return queuedCount > 0 ? { type: "queue-takes-over" } : { type: "report", videoId };
}

/** Consecutive house errors before the TV gives up and says so. */
export const HOUSE_ERROR_LIMIT = 5;

export type ErrorPlan =
  | { type: "fail-queue-item"; itemId: string; code: number }
  | { type: "skip-house-track"; delayMs: number; errors: number }
  | { type: "give-up-house"; errors: number }
  | null;

export function planPlayerError(loaded: Loaded, code: number, houseErrors: number): ErrorPlan {
  if (loaded.kind === "queue") return { type: "fail-queue-item", itemId: loaded.itemId, code };
  if (loaded.kind === "house") {
    const errors = houseErrors + 1;
    return errors >= HOUSE_ERROR_LIMIT ? { type: "give-up-house", errors } : { type: "skip-house-track", delayMs: 1000, errors };
  }
  return null;
}

/**
 * iOS Safari won't start a video until the player itself has been tapped. A load that hasn't reached
 * PLAYING by now, while not paused, needs that tap. After coming back from the background the wait
 * is a little shorter, since the player was already going.
 */
export const TAP_AFTER_MS = 4000;
export const TAP_AFTER_RETURN_MS = 3000;

export function needsTap(o: {
  now: number;
  loadedAt: number | null;
  playing: boolean;
  paused: boolean;
  mode: TvPlayerDTO["mode"];
  afterMs?: number;
}): boolean {
  if (o.mode === "idle" || o.paused || o.playing || o.loadedAt === null) return false;
  return o.now - o.loadedAt >= (o.afterMs ?? TAP_AFTER_MS);
}

export const TAP_ERROR = "Tap the video to start the music.";

/** What the heartbeat reports as `error`: the most pressing thing, or null. */
export function heartbeatError(o: { needsTap: boolean; houseFailure: string | null }): string | null {
  if (o.houseFailure) return o.houseFailure;
  return o.needsTap ? TAP_ERROR : null;
}

export const houseFailureMessage = (reason: string): string => `The house playlist won't play: ${reason}`;

/** Whole seconds for the heartbeat; null for anything the player can't say yet. */
export function wholeSeconds(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

/** Wait after the nth failed request in a row (1-based): 3 s, 6 s, 12 s … capped at 30 s. */
export const backoffMs = (failures: number): number => Math.min(30_000, 3_000 * 2 ** Math.max(0, failures - 1));
