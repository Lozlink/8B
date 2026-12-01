import { describe, expect, it } from "vitest";
import { checkFloatCount, checkMovement, countedByline, floatSourceText, movementLabel } from "./drawer";

describe("checkFloatCount", () => {
  it("takes dollars in 5c steps", () => {
    expect(checkFloatCount("200", "")).toEqual({ ok: true, floatCents: 20000, note: null });
    expect(checkFloatCount("$150.05", "  all coins ")).toEqual({ ok: true, floatCents: 15005, note: "all coins" });
    expect(checkFloatCount("0", "")).toMatchObject({ ok: true, floatCents: 0 });
  });
  it("stays quiet while empty", () => {
    expect(checkFloatCount("  ", "")).toEqual({ ok: false, error: null });
  });
  it("refuses anything but 5c steps, junk, and over $100,000", () => {
    expect(checkFloatCount("10.03", "")).toEqual({ ok: false, error: "Cash comes in 5c steps. Check the amount." });
    expect(checkFloatCount("abc", "")).toMatchObject({ ok: false });
    expect(checkFloatCount("1,5", "")).toMatchObject({ ok: false });
    expect(checkFloatCount("100000.05", "")).toMatchObject({ ok: false });
    expect(checkFloatCount("100000", "")).toMatchObject({ ok: true });
  });
  it("limits the note", () => {
    expect(checkFloatCount("200", "x".repeat(301))).toMatchObject({ ok: false });
  });
});

describe("checkMovement", () => {
  it("takes an amount and a reason", () => {
    expect(checkMovement("20", " Milk run ")).toEqual({ ok: true, amountCents: 2000, reason: "Milk run" });
    expect(checkMovement("0.05", "abc")).toMatchObject({ ok: true, amountCents: 5 });
  });
  it("needs more than nothing, 5c steps, and at most $10,000", () => {
    expect(checkMovement("0", "milk")).toMatchObject({ ok: false });
    expect(checkMovement("0.02", "milk")).toEqual({ ok: false, error: "Cash comes in 5c steps. Check the amount." });
    expect(checkMovement("10000.05", "milk")).toMatchObject({ ok: false });
    expect(checkMovement("10000", "milk")).toMatchObject({ ok: true });
  });
  it("needs a reason of 3 to 200 characters", () => {
    expect(checkMovement("5", "")).toEqual({ ok: false, error: null });
    expect(checkMovement("5", "ab")).toMatchObject({ ok: false });
    expect(checkMovement("5", "x".repeat(201))).toMatchObject({ ok: false });
    expect(checkMovement("5", "x".repeat(200))).toMatchObject({ ok: true });
  });
});

describe("wording", () => {
  it("labels the direction", () => {
    expect(movementLabel("in")).toBe("Paid in");
    expect(movementLabel("out")).toBe("Paid out");
  });
  it("says who counted the float and when, in the venue's time", () => {
    expect(countedByline("2026-12-01T21:55:00.000Z", "Sam", "Australia/Sydney")).toMatch(/^counted .*08:55.* by Sam$/);
    expect(floatSourceText({ at: "2026-12-01T21:55:00.000Z", byName: "Sam" }, "Australia/Sydney")).toMatch(
      /^Counted when the day opened, .*08:55.* by Sam$/,
    );
    expect(floatSourceText(null, "Australia/Sydney")).toBe("Typed at close");
  });
});
