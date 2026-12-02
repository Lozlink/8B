import { describe, expect, it } from "vitest";
import type { TvDTO } from "@/lib/domain/types";
import {
  agoLabel,
  requestSourceLabel,
  linkIntent,
  livePositionS,
  nowAddedByLabel,
  progressFraction,
  recentStatus,
  playerState,
} from "./music-view";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");

function tv(over: Partial<TvDTO> = {}, now: Partial<NonNullable<TvDTO["now"]>> | null = {}): TvDTO {
  return {
    serverNow: new Date(T0).toISOString(),
    mode: "queue",
    now:
      now === null
        ? null
        : {
            videoId: "dQw4w9WgXcQ",
            title: "Song",
            channel: "Chan",
            durationS: 200,
            itemId: "i1",
            addedByName: "Sam",
            positionS: 30,
            positionAt: new Date(T0).toISOString(),
            ...now,
          },
    paused: false,
    volume: 50,
    queue: [],
    recent: [],
    house: null,
    player: { deviceId: "d1", online: true, lastSeenAt: null, deviceLabel: "Lounge TV", error: null },
    searchEnabled: true,
    requests: [],
    requestsOpen: true,
    ...over,
  };
}

describe("livePositionS", () => {
  it("advances with the clock while playing", () => {
    expect(livePositionS(tv(), T0 + 10_000, 0)).toBe(40);
  });
  it("applies the clock offset", () => {
    expect(livePositionS(tv(), T0 + 10_000, 5_000)).toBe(45);
  });
  it("holds while paused or offline", () => {
    expect(livePositionS(tv({ paused: true }), T0 + 10_000, 0)).toBe(30);
    const offline = tv();
    offline.player.online = false;
    expect(livePositionS(offline, T0 + 10_000, 0)).toBe(30);
  });
  it("clamps to the duration and never goes negative", () => {
    expect(livePositionS(tv(), T0 + 999_000, 0)).toBe(200);
    expect(livePositionS(tv({}, { positionS: 5 }), T0 - 60_000, 0)).toBe(5);
  });
  it("is null before the TV reports, or when idle", () => {
    expect(livePositionS(tv({}, { positionS: null, positionAt: null }), T0, 0)).toBeNull();
    expect(livePositionS(tv({ mode: "idle" }, null), T0, 0)).toBeNull();
  });
  it("does not clamp when the duration is unknown", () => {
    expect(livePositionS(tv({}, { durationS: null }), T0 + 999_000, 0)).toBe(1029);
  });
});

describe("helpers", () => {
  it("progressFraction", () => {
    expect(progressFraction(50, 200)).toBe(0.25);
    expect(progressFraction(50, null)).toBeNull();
    expect(progressFraction(null, 200)).toBeNull();
    expect(progressFraction(300, 200)).toBe(1);
  });
  it("nowAddedByLabel", () => {
    expect(nowAddedByLabel(tv())).toBe("Added by Sam");
    expect(nowAddedByLabel(tv({ mode: "house" }, { itemId: null }))).toBe("House playlist");
    expect(nowAddedByLabel(tv({ mode: "idle" }, null))).toBeNull();
  });
  it("playerState", () => {
    expect(playerState(tv(), "d1")).toEqual({ kind: "here" });
    expect(playerState(tv(), "d2")).toEqual({ kind: "other", label: "Lounge TV", online: true });
    const none = tv();
    none.player.deviceId = null;
    expect(playerState(none, "d1")).toEqual({ kind: "none" });
  });
  it("recentStatus", () => {
    expect(recentStatus("played").label).toBe("Played");
    expect(recentStatus("skipped").label).toBe("Skipped");
    expect(recentStatus("failed").label).toBe("Couldn't play");
  });
});

describe("linkIntent", () => {
  it("reads each kind of link", () => {
    expect(linkIntent("").kind).toBe("empty");
    expect(linkIntent("hello there").kind).toBe("invalid");
    expect(linkIntent("https://youtu.be/dQw4w9WgXcQ").kind).toBe("video");
    expect(linkIntent("https://www.youtube.com/playlist?list=PLabcdefghijklmnop").kind).toBe("playlist");
    expect(linkIntent("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijklmnop").kind).toBe("both");
    expect(linkIntent("https://www.youtube.com/playlist?list=RDabcdefghijklmnop").kind).toBe("mix");
  });
  it("a video inside a Mix is just a video", () => {
    expect(linkIntent("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ").kind).toBe("video");
  });
});

describe("agoLabel", () => {
  const at = (msAgo: number) => new Date(T0 - msAgo).toISOString();
  it("reads naturally", () => {
    expect(agoLabel(at(10_000), T0)).toBe("just now");
    expect(agoLabel(at(2 * 60_000 + 5_000), T0)).toBe("2 min ago");
    expect(agoLabel(at(90 * 60_000), T0)).toBe("1 hr ago");
    expect(agoLabel(at(25 * 3_600_000), T0)).toBe("1 day ago");
    expect(agoLabel(at(-5_000), T0)).toBe("just now");
    expect(agoLabel("nope", T0)).toBe("");
  });
});

describe("requestSourceLabel", () => {
  it("names the table or says none", () => {
    expect(requestSourceLabel(null)).toBe("No table");
    expect(requestSourceLabel("3")).toBe("Table 3");
    expect(requestSourceLabel("Table 3")).toBe("Table 3");
  });
});
