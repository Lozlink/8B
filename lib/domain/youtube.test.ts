import { describe, expect, it } from "vitest";
import { decodeEntities, formatDuration, isMixId, isPlaylistId, parseIsoDuration, parseYoutubeLink } from "./youtube";

const V = "dQw4w9WgXcQ";
const L = "PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI";

describe("parseYoutubeLink", () => {
  it.each([
    [V, { videoId: V, playlistId: null }],
    [`https://www.youtube.com/watch?v=${V}`, { videoId: V, playlistId: null }],
    [`youtube.com/watch?v=${V}&t=42s`, { videoId: V, playlistId: null }],
    [`https://youtu.be/${V}?si=abc`, { videoId: V, playlistId: null }],
    [`https://m.youtube.com/watch?v=${V}`, { videoId: V, playlistId: null }],
    [`https://music.youtube.com/watch?v=${V}&list=${L}`, { videoId: V, playlistId: L }],
    [`https://www.youtube.com/shorts/${V}`, { videoId: V, playlistId: null }],
    [`https://www.youtube.com/embed/${V}`, { videoId: V, playlistId: null }],
    [`https://www.youtube.com/live/${V}?feature=share`, { videoId: V, playlistId: null }],
    [`https://www.youtube-nocookie.com/embed/${V}`, { videoId: V, playlistId: null }],
    [`https://www.youtube.com/playlist?list=${L}`, { videoId: null, playlistId: L }],
    [L, { videoId: null, playlistId: L }],
    [`  https://youtu.be/${V}  `, { videoId: V, playlistId: null }],
  ])("reads %s", (input, want) => {
    expect(parseYoutubeLink(input)).toEqual(want);
  });

  it.each([
    "",
    "hello there",
    "https://vimeo.com/12345",
    `https://evil.example/watch?v=${V}`,
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/@somechannel",
    `javascript:alert(1)//youtube.com/watch?v=${V}`,
  ])("rejects %s", (input) => {
    expect(parseYoutubeLink(input)).toBeNull();
  });
});

describe("playlist ids", () => {
  it("knows a Mix and the private lists can't be the house playlist", () => {
    expect(isPlaylistId(L)).toBe(true);
    expect(isMixId(`RD${V}`)).toBe(true);
    expect(isPlaylistId(`RD${V}`)).toBe(false);
    expect(isPlaylistId("WL")).toBe(false);
    expect(isPlaylistId("LL")).toBe(false);
  });
});

describe("durations", () => {
  it("parses ISO 8601 durations from the Data API", () => {
    expect(parseIsoDuration("PT4M13S")).toBe(253);
    expect(parseIsoDuration("PT1H2M3S")).toBe(3723);
    expect(parseIsoDuration("PT45S")).toBe(45);
    expect(parseIsoDuration("P1DT1S")).toBe(86401);
    expect(parseIsoDuration("P0D")).toBe(0);
    expect(parseIsoDuration("PT")).toBeNull();
    expect(parseIsoDuration("nonsense")).toBeNull();
  });
  it("formats them for people", () => {
    expect(formatDuration(187)).toBe("3:07");
    expect(formatDuration(3723)).toBe("1:02:03");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(-5)).toBe("0:00");
  });
});

describe("decodeEntities", () => {
  it("undoes the HTML escaping in search titles", () => {
    expect(decodeEntities("AC&#39;DC &amp; Friends &quot;Live&quot; &lt;3 &#x1F3B1;")).toBe(`AC'DC & Friends "Live" <3 🎱`);
    expect(decodeEntities("&bogus; &#0;")).toBe("&bogus; &#0;");
  });
});
