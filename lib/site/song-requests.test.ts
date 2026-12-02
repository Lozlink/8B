import { describe, expect, it } from "vitest";
import {
  MAX_AGE_MS,
  MAX_STORED,
  STORAGE_KEY,
  addStored,
  formatClock,
  formatMoney,
  isRequested,
  liveElapsedS,
  looksLikeLink,
  parseStored,
  pruneStored,
  readStored,
  sortByStored,
  spokenClock,
  statusLabel,
  writeStored,
} from "./song-requests";
import type { PublicSongRequestDTO } from "@/lib/domain/types";

const NOW = 1_800_000_000_000;
const req = (id: string, videoId: string, status: PublicSongRequestDTO["status"]): PublicSongRequestDTO => ({
  id,
  videoId,
  title: id,
  channel: null,
  status,
  ahead: null,
});

describe("stored requests", () => {
  it("keeps the newest 10", () => {
    const list = Array.from({ length: 14 }, (_, i) => ({ id: `r${i}`, at: NOW - 14_000 + i * 1000 }));
    const out = pruneStored(list, NOW);
    expect(out).toHaveLength(MAX_STORED);
    expect(out[0].id).toBe("r13");
    expect(out[9].id).toBe("r4");
  });
  it("drops anything older than 6 hours", () => {
    const out = pruneStored(
      [
        { id: "old", at: NOW - MAX_AGE_MS - 1 },
        { id: "edge", at: NOW - MAX_AGE_MS },
        { id: "new", at: NOW },
      ],
      NOW,
    );
    expect(out.map((r) => r.id)).toEqual(["new", "edge"]);
  });
  it("lists an id once", () => {
    const out = addStored([{ id: "a", at: NOW - 5000 }], "a", NOW);
    expect(out).toEqual([{ id: "a", at: NOW }]);
  });
  it("shrugs off junk", () => {
    expect(parseStored(null, NOW)).toEqual([]);
    expect(parseStored("{nope", NOW)).toEqual([]);
    expect(parseStored('{"a":1}', NOW)).toEqual([]);
    expect(parseStored(JSON.stringify([{ id: "a", at: NOW }, { id: 3, at: NOW }, null, "x"]), NOW)).toEqual([{ id: "a", at: NOW }]);
  });
  it("round-trips through storage and survives storage that throws", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    writeStored(storage, [{ id: "a", at: NOW }]);
    expect(data.has(STORAGE_KEY)).toBe(true);
    expect(readStored(storage, NOW)).toEqual([{ id: "a", at: NOW }]);
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readStored(broken, NOW)).toEqual([]);
    expect(() => writeStored(broken, [])).not.toThrow();
    expect(readStored(null, NOW)).toEqual([]);
  });
  it("orders the server's answers newest-sent first", () => {
    const stored = [
      { id: "b", at: NOW },
      { id: "a", at: NOW - 1000 },
    ];
    const out = sortByStored([req("a", "v1", "queued"), req("b", "v2", "waiting")], stored);
    expect(out.map((r) => r.id)).toEqual(["b", "a"]);
  });
});

describe("statuses", () => {
  it("reads naturally", () => {
    expect(statusLabel("waiting", null)).toBe("Waiting for approval");
    expect(statusLabel("queued", 0)).toBe("Up next");
    expect(statusLabel("queued", 3)).toBe("3 songs ahead");
    expect(statusLabel("queued", 1)).toBe("1 song ahead");
    expect(statusLabel("queued", null)).toBe("In the queue");
    expect(statusLabel("playing", null)).toBe("Playing now");
    expect(statusLabel("played", null)).toBe("Played");
    expect(statusLabel("not_played", null)).toBe("Not played");
  });
  it("counts a video as requested only while it is waiting or queued", () => {
    const list = [req("a", "v1", "waiting"), req("b", "v2", "played"), req("c", "v3", "not_played")];
    expect(isRequested(list, "v1")).toBe(true);
    expect(isRequested(list, "v2")).toBe(false);
    expect(isRequested(list, "v3")).toBe(false);
    expect(isRequested(list, "v4")).toBe(false);
  });
});

describe("the clock", () => {
  it("adds the time since the phone got the answer", () => {
    expect(liveElapsedS(600, NOW, NOW + 4500)).toBe(604);
    expect(liveElapsedS(600, NOW, NOW - 3000)).toBe(600);
  });
  it("formats h:mm:ss", () => {
    expect(formatClock(0)).toBe("0:00:00");
    expect(formatClock(125)).toBe("0:02:05");
    expect(formatClock(3723)).toBe("1:02:03");
    expect(formatClock(-4)).toBe("0:00:00");
  });
  it("formats dollars", () => {
    expect(formatMoney(0)).toBe("$0.00");
    expect(formatMoney(2450)).toBe("$24.50");
    expect(formatMoney(5)).toBe("$0.05");
    expect(formatMoney(123456)).toBe("$1,234.56");
  });
  it("speaks the time", () => {
    expect(spokenClock(0)).toBe("0 minutes");
    expect(spokenClock(3723)).toBe("1 hour 2 minutes");
    expect(spokenClock(7200)).toBe("2 hours");
  });
});

describe("looksLikeLink", () => {
  it("spots addresses and leaves song names alone", () => {
    expect(looksLikeLink("https://open.spotify.com/track/abc")).toBe(true);
    expect(looksLikeLink("www.example.com")).toBe(true);
    expect(looksLikeLink("example.com/watch")).toBe(true);
    expect(looksLikeLink("mr brightside")).toBe(false);
    expect(looksLikeLink("AC/DC thunderstruck")).toBe(false);
    expect(looksLikeLink("blink-182")).toBe(false);
  });
});
