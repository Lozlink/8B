import { describe, expect, it } from "vitest";
import { formatAuMobile, maskPhone, normalizeAuMobile, paidMessage, progressText } from "./loyalty";

describe("normalizeAuMobile", () => {
  it("accepts the ways a mobile gets typed", () => {
    for (const input of ["0412345678", "0412 345 678", "0412-345-678", "+61412345678", "+61 412 345 678", "61412345678", "(0412) 345 678"]) {
      expect(normalizeAuMobile(input)).toBe("0412345678");
    }
  });
  it("refuses anything that isn't an Australian mobile", () => {
    for (const input of ["", "412345678", "0312345678", "041234567", "04123456789", "+64212345678", "0412 345 67a", "phone"]) {
      expect(normalizeAuMobile(input)).toBeNull();
    }
  });
});

describe("maskPhone", () => {
  it("shows only the last three digits", () => {
    expect(maskPhone("0412345678")).toBe("04xx xxx 678");
  });
  it("is empty for no number or a malformed one", () => {
    expect(maskPhone(null)).toBe("");
    expect(maskPhone("12345")).toBe("");
  });
});

describe("formatAuMobile", () => {
  it("groups a stored number", () => {
    expect(formatAuMobile("0412345678")).toBe("0412 345 678");
  });
});

describe("progressText", () => {
  it("never reads below zero", () => {
    expect(progressText(7, 10)).toBe("7 of 10");
    expect(progressText(-2, 10)).toBe("0 of 10");
    expect(progressText(12, 10)).toBe("12 of 10");
  });
});

describe("paidMessage", () => {
  const base = { memberName: "Sam", target: 10, rewardName: "Free hour" };
  it("says what paying the bill did", () => {
    expect(paidMessage({ ...base, outcome: "visit", balance: 8 })).toBe("Visit 8 of 10 counted for Sam.");
    expect(paidMessage({ ...base, outcome: "visit", balance: 10 })).toBe("Visit 10 of 10 counted. Sam has a Free hour ready.");
    expect(paidMessage({ ...base, outcome: "redeemed", balance: 0 })).toBe("Free hour used.");
    expect(paidMessage({ ...base, outcome: "already_counted", balance: 8 })).toBe("Sam's visit was already counted today.");
    expect(paidMessage({ ...base, outcome: "too_short", balance: 8 })).toBe("Too short to count as a visit for Sam.");
  });
});
