import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNativeShell, postMusicState, resetMusicState } from "./native-shell";

const WRAPPER_UA = "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 8BallLoungeApp/1.0";
const SAFARI_UA = "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1";

function stubWindow(webkit?: unknown) {
  vi.stubGlobal("window", webkit === undefined ? {} : { webkit });
}

describe("isNativeShell", () => {
  it("detects the wrapper's user agent", () => {
    expect(isNativeShell(WRAPPER_UA)).toBe(true);
    expect(isNativeShell(SAFARI_UA)).toBe(false);
    expect(isNativeShell("")).toBe(false);
  });
});

describe("postMusicState", () => {
  beforeEach(() => {
    resetMusicState();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setup(ua: string) {
    const postMessage = vi.fn();
    stubWindow({ messageHandlers: { music: { postMessage } } });
    vi.stubGlobal("navigator", { userAgent: ua });
    return postMessage;
  }

  it("posts the state inside the wrapper", () => {
    const post = setup(WRAPPER_UA);
    postMusicState({ active: true, shouldPlay: true });
    expect(post).toHaveBeenCalledWith({ active: true, shouldPlay: true });
  });

  it("skips identical consecutive posts but sends changes", () => {
    const post = setup(WRAPPER_UA);
    postMusicState({ active: true, shouldPlay: true });
    postMusicState({ active: true, shouldPlay: true });
    postMusicState({ active: true, shouldPlay: false });
    postMusicState({ active: true, shouldPlay: false });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("force sends even when unchanged", () => {
    const post = setup(WRAPPER_UA);
    postMusicState({ active: false, shouldPlay: false });
    postMusicState({ active: false, shouldPlay: false }, { force: true });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("does nothing outside the wrapper", () => {
    const post = setup(SAFARI_UA);
    postMusicState({ active: true, shouldPlay: true });
    expect(post).not.toHaveBeenCalled();
  });

  it("does not throw without window.webkit", () => {
    stubWindow();
    vi.stubGlobal("navigator", { userAgent: WRAPPER_UA });
    expect(() => postMusicState({ active: true, shouldPlay: true })).not.toThrow();
    stubWindow({ messageHandlers: {} });
    expect(() => postMusicState({ active: true, shouldPlay: true })).not.toThrow();
  });

  it("does not throw when the handler throws", () => {
    stubWindow({ messageHandlers: { music: { postMessage: () => { throw new Error("boom"); } } } });
    vi.stubGlobal("navigator", { userAgent: WRAPPER_UA });
    expect(() => postMusicState({ active: true, shouldPlay: true })).not.toThrow();
  });
});
