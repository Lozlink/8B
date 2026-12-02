/**
 * The staff app can run inside a native iPad wrapper (WKWebView). The wrapper keeps audio going in
 * the background and needs to know whether music should be playing. Everything here is a no-op in a
 * normal browser and never throws.
 */

const UA_MARKER = "8BallLoungeApp/";

export interface MusicState {
  active: boolean;
  shouldPlay: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** True inside the native wrapper, which adds `8BallLoungeApp/` to the user agent. */
export function isNativeShell(ua?: string): boolean {
  try {
    const agent = ua ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
    return typeof agent === "string" && agent.includes(UA_MARKER);
  } catch {
    return false;
  }
}

/** Subscribe for useSyncExternalStore: the user agent never changes. */
export const subscribeNativeShell = (): (() => void) => () => undefined;

let last: MusicState | null = null;

/** Starts the dedupe afresh (tests). */
export function resetMusicState(): void {
  last = null;
}

type MusicHandler = { postMessage: (message: unknown) => void };

function musicHandler(): MusicHandler | null {
  if (typeof window === "undefined") return null;
  const webkit: unknown = (window as unknown as Record<string, unknown>).webkit;
  if (!isRecord(webkit)) return null;
  const handlers = webkit.messageHandlers;
  if (!isRecord(handlers)) return null;
  const music = handlers.music;
  if (!isRecord(music) || typeof music.postMessage !== "function") return null;
  return { postMessage: (m) => (music.postMessage as (m: unknown) => void).call(music, m) };
}

/**
 * Tells the wrapper whether music should be playing. Identical consecutive posts are skipped unless
 * `force` is set (used on activation and deactivation, which are always announced).
 */
export function postMusicState(state: MusicState, opts?: { force?: boolean }): void {
  try {
    if (!isNativeShell()) return;
    if (!opts?.force && last && last.active === state.active && last.shouldPlay === state.shouldPlay) return;
    const handler = musicHandler();
    if (!handler) return;
    handler.postMessage({ active: state.active, shouldPlay: state.shouldPlay });
    last = { active: state.active, shouldPlay: state.shouldPlay };
  } catch {
    // The wrapper is not ours to break the page over.
  }
}
