import { describe, expect, it } from "vitest";
import type { TvPlayerDTO } from "@/lib/domain/types";
import {
  type ApplyContext,
  backoffMs,
  heartbeatError,
  needsTap,
  planApply,
  planEnded,
  planHouseTrackChange,
  planPlayerError,
  shouldRestartHouse,
  wholeSeconds,
} from "./tv-player-logic";

const track = (n: number) => ({ videoId: `vid${String(n).padStart(8, "0")}`, title: `Song ${n}`, channel: "Chan", durationS: 200 });

function state(over: Partial<TvPlayerDTO> = {}): TvPlayerDTO {
  return { playerDeviceId: "dev1", mode: "idle", item: null, startAtS: 0, house: null, upNext: [], queuedCount: 0, paused: false, volume: 50, skipSeq: 0, ...over };
}
const queueState = (over: Partial<TvPlayerDTO> = {}) => state({ mode: "queue", item: { ...track(1), id: "i1" }, ...over });
const houseState = (over: Partial<TvPlayerDTO> = {}) => state({ mode: "house", house: { playlistId: "PLhouse", index: 2 }, ...over });

function ctx(over: Partial<ApplyContext> = {}): ApplyContext {
  return { ready: true, loaded: { kind: "none" }, appliedVolume: 50, appliedPaused: false, seenSkipSeq: 0, ...over };
}
const types = (a: { actions: { type: string }[] }) => a.actions.map((x) => x.type);

describe("planApply", () => {
  it("does nothing before the tap", () => {
    expect(planApply(queueState({ skipSeq: 4 }), ctx({ ready: false })).actions).toEqual([]);
  });

  it("loads the queue item at the start offset", () => {
    const p = planApply(queueState({ startAtS: 42 }), ctx());
    expect(p.actions).toEqual([{ type: "load-video", itemId: "i1", videoId: track(1).videoId, startAtS: 42 }, { type: "play" }]);
  });

  it("leaves the item alone when it is already loaded", () => {
    expect(planApply(queueState(), ctx({ loaded: { kind: "queue", itemId: "i1" } })).actions).toEqual([]);
  });

  it("switches to a different queue item", () => {
    const p = planApply(queueState(), ctx({ loaded: { kind: "queue", itemId: "i0" } }));
    expect(types(p)).toEqual(["load-video", "play"]);
  });

  it("sets volume only when it changed", () => {
    const loaded = { kind: "queue", itemId: "i1" } as const;
    expect(planApply(queueState({ volume: 80 }), ctx({ loaded })).actions).toEqual([{ type: "set-volume", volume: 80 }]);
    expect(planApply(queueState({ volume: 50 }), ctx({ loaded })).actions).toEqual([]);
    expect(planApply(queueState({ volume: 0 }), ctx({ loaded, appliedVolume: null })).actions).toEqual([{ type: "set-volume", volume: 0 }]);
  });

  it("pauses and resumes", () => {
    const loaded = { kind: "queue", itemId: "i1" } as const;
    expect(planApply(queueState({ paused: true }), ctx({ loaded })).actions).toEqual([{ type: "pause" }]);
    expect(planApply(queueState({ paused: false }), ctx({ loaded, appliedPaused: true })).actions).toEqual([{ type: "play" }]);
  });

  it("re-pauses after loading a track while paused", () => {
    const p = planApply(queueState({ paused: true }), ctx({ appliedPaused: true }));
    expect(types(p)).toEqual(["load-video", "pause"]);
  });

  it("loads the house playlist at its index", () => {
    expect(planApply(houseState(), ctx()).actions).toEqual([{ type: "load-playlist", playlistId: "PLhouse", index: 2 }, { type: "play" }]);
  });

  it("does not reload the same house playlist, but does load a changed one", () => {
    expect(planApply(houseState(), ctx({ loaded: { kind: "house", playlistId: "PLhouse" } })).actions).toEqual([]);
    const p = planApply(houseState(), ctx({ loaded: { kind: "house", playlistId: "PLold" } }));
    expect(types(p)).toEqual(["load-playlist", "play"]);
  });

  it("lets a house track finish when the queue gets items", () => {
    const p = planApply(houseState({ queuedCount: 2 }), ctx({ loaded: { kind: "house", playlistId: "PLhouse" } }));
    expect(p.actions).toEqual([]);
  });

  it("goes back to the house playlist when a queue item is done and the queue is empty", () => {
    const p = planApply(houseState(), ctx({ loaded: { kind: "queue", itemId: "i1" } }));
    expect(types(p)).toEqual(["load-playlist", "play"]);
  });

  it("stops once when idle", () => {
    expect(planApply(state(), ctx({ loaded: { kind: "queue", itemId: "i1" } })).actions).toEqual([{ type: "stop" }]);
    expect(planApply(state(), ctx({ loaded: { kind: "idle" } })).actions).toEqual([]);
  });

  it("treats house with no playlist as idle", () => {
    expect(types(planApply(state({ mode: "house", house: null }), ctx({ loaded: { kind: "house", playlistId: "x" } })))).toEqual(["stop"]);
  });

  describe("skips", () => {
    it("skips the queue item once for a higher skipSeq", () => {
      const loaded = { kind: "queue", itemId: "i1" } as const;
      const p = planApply(queueState({ skipSeq: 3 }), ctx({ loaded, seenSkipSeq: 2 }));
      expect(p.actions).toEqual([{ type: "next", endedItemId: "i1", outcome: "skipped" }]);
      expect(p.seenSkipSeq).toBe(3);
      // The same state again (a refetch before the server moved on) must not skip twice.
      expect(planApply(queueState({ skipSeq: 3 }), ctx({ loaded, seenSkipSeq: p.seenSkipSeq })).actions).toEqual([]);
    });

    it("loads, not skips, when the server already moved to another item", () => {
      const p = planApply(queueState({ skipSeq: 3 }), ctx({ loaded: { kind: "queue", itemId: "i0" }, seenSkipSeq: 2 }));
      expect(types(p)).toEqual(["load-video", "play"]);
      expect(p.seenSkipSeq).toBe(3);
    });

    it("ignores skips at or below the baseline", () => {
      const loaded = { kind: "queue", itemId: "i1" } as const;
      expect(planApply(queueState({ skipSeq: 5 }), ctx({ loaded, seenSkipSeq: 5 })).actions).toEqual([]);
      expect(planApply(queueState({ skipSeq: 4 }), ctx({ loaded, seenSkipSeq: 5 })).seenSkipSeq).toBe(5);
    });

    it("records a skip seen while idle without acting", () => {
      const p = planApply(state({ skipSeq: 9 }), ctx({ loaded: { kind: "idle" }, seenSkipSeq: 1 }));
      expect(p.actions).toEqual([]);
      expect(p.seenSkipSeq).toBe(9);
    });

    it("house skip hands over to the queue when something is queued", () => {
      const p = planApply(houseState({ skipSeq: 1, queuedCount: 1 }), ctx({ loaded: { kind: "house", playlistId: "PLhouse" } }));
      expect(p.actions).toEqual([{ type: "next", endedItemId: null, outcome: "skipped" }]);
    });

    it("house skip with an empty queue moves the playlist on", () => {
      const p = planApply(houseState({ skipSeq: 1 }), ctx({ loaded: { kind: "house", playlistId: "PLhouse" } }));
      expect(p.actions).toEqual([{ type: "next-video" }]);
    });
  });
});

describe("planEnded", () => {
  it("reports a queue item played, once", () => {
    const a = planEnded({ kind: "queue", itemId: "i1" }, null, null);
    expect(a?.action).toEqual({ type: "next", endedItemId: "i1", outcome: "played" });
    expect(planEnded({ kind: "queue", itemId: "i1" }, a?.key ?? null, null)).toBeNull();
    expect(planEnded({ kind: "queue", itemId: "i2" }, a?.key ?? null, null)).not.toBeNull();
  });

  it("reports a house track with a null item id", () => {
    const a = planEnded({ kind: "house", playlistId: "PL" }, null, "abc");
    expect(a?.action).toEqual({ type: "next", endedItemId: null, outcome: "played" });
    expect(planEnded({ kind: "house", playlistId: "PL" }, a?.key ?? null, "abc")).toBeNull();
    expect(planEnded({ kind: "house", playlistId: "PL" }, a?.key ?? null, "def")).not.toBeNull();
  });

  it("ignores ENDED when nothing is loaded", () => {
    expect(planEnded({ kind: "idle" }, null, null)).toBeNull();
    expect(planEnded({ kind: "none" }, null, null)).toBeNull();
  });
});

describe("shouldRestartHouse", () => {
  it("restarts only when the server says house, nothing is queued and the player is still ended", () => {
    expect(shouldRestartHouse(houseState(), true)).toBe(true);
    expect(shouldRestartHouse(houseState(), false)).toBe(false);
    expect(shouldRestartHouse(houseState({ queuedCount: 1 }), true)).toBe(false);
    expect(shouldRestartHouse(queueState(), true)).toBe(false);
  });
});

describe("planHouseTrackChange", () => {
  const house = { kind: "house", playlistId: "PL" } as const;
  it("reports a new house track", () => {
    expect(planHouseTrackChange(house, "a", "b", 0)).toEqual({ type: "report", videoId: "b" });
    expect(planHouseTrackChange(house, null, "b", 0)).toEqual({ type: "report", videoId: "b" });
  });
  it("lets the queue take over when something is waiting", () => {
    expect(planHouseTrackChange(house, "a", "b", 2)).toEqual({ type: "queue-takes-over" });
  });
  it("ignores the same track, no id, and non-house loads", () => {
    expect(planHouseTrackChange(house, "a", "a", 0)).toBeNull();
    expect(planHouseTrackChange(house, "a", null, 0)).toBeNull();
    expect(planHouseTrackChange({ kind: "queue", itemId: "i" }, null, "b", 0)).toBeNull();
  });
});

describe("planPlayerError", () => {
  it("fails a queue item", () => {
    expect(planPlayerError({ kind: "queue", itemId: "i1" }, 150, 0)).toEqual({ type: "fail-queue-item", itemId: "i1", code: 150 });
  });
  it("skips a bad house track, then gives up on the fifth in a row", () => {
    const h = { kind: "house", playlistId: "PL" } as const;
    expect(planPlayerError(h, 100, 0)).toEqual({ type: "skip-house-track", delayMs: 1000, errors: 1 });
    expect(planPlayerError(h, 100, 3)).toEqual({ type: "skip-house-track", delayMs: 1000, errors: 4 });
    expect(planPlayerError(h, 100, 4)).toEqual({ type: "give-up-house", errors: 5 });
  });
  it("ignores errors with nothing loaded", () => {
    expect(planPlayerError({ kind: "idle" }, 2, 0)).toBeNull();
  });
});

describe("needsTap", () => {
  const base = { now: 10_000, loadedAt: 1_000, playing: false, paused: false, mode: "queue" as const };
  it("is true after 4 s without playing", () => {
    expect(needsTap(base)).toBe(true);
    expect(needsTap({ ...base, now: 4_999 })).toBe(false);
  });
  it("waits less after coming back from the background", () => {
    expect(needsTap({ ...base, now: 4_000, afterMs: 3000 })).toBe(true);
    expect(needsTap({ ...base, now: 3_999, afterMs: 3000 })).toBe(false);
  });
  it("is false when playing, paused, idle or nothing loaded", () => {
    expect(needsTap({ ...base, playing: true })).toBe(false);
    expect(needsTap({ ...base, paused: true })).toBe(false);
    expect(needsTap({ ...base, mode: "idle" })).toBe(false);
    expect(needsTap({ ...base, loadedAt: null })).toBe(false);
  });
});

describe("heartbeatError", () => {
  it("prefers the house failure, then the tap message, else null", () => {
    expect(heartbeatError({ needsTap: true, houseFailure: "x" })).toBe("x");
    expect(heartbeatError({ needsTap: true, houseFailure: null })).toBe("Tap the video to start the music.");
    expect(heartbeatError({ needsTap: false, houseFailure: null })).toBeNull();
  });
});

describe("small helpers", () => {
  it("rounds heartbeat seconds and nulls the rest", () => {
    expect(wholeSeconds(12.6)).toBe(13);
    expect(wholeSeconds(0)).toBe(0);
    expect(wholeSeconds(NaN)).toBeNull();
    expect(wholeSeconds(-1)).toBeNull();
    expect(wholeSeconds(undefined)).toBeNull();
  });
  it("backs off and caps", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([3000, 6000, 12000, 24000, 30000, 30000]);
  });
});
