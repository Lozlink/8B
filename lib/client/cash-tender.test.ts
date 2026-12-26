import { describe, expect, it } from "vitest";
import { cashDueCents } from "@/lib/domain/bill";
import { centsToField } from "./money";
import { checkTender, tenderBlocksPayment, tenderLabel, tenderSuggestions } from "./cash-tender";

describe("tenderSuggestions", () => {
  it("offers the next step up in each note", () => {
    expect(tenderSuggestions(3750)).toEqual([4000, 5000, 10000]);
    expect(tenderSuggestions(800)).toEqual([1000, 2000, 5000, 10000]);
    expect(tenderSuggestions(5)).toEqual([500, 1000, 2000, 5000, 10000]);
  });

  it("leaves the exact amount out when the bill is a round one", () => {
    expect(tenderSuggestions(2500)).toEqual([3000, 4000, 5000, 10000]);
    expect(tenderSuggestions(5000)).toEqual([5500, 6000, 10000]);
    expect(tenderSuggestions(10000)).toEqual([10500, 11000, 12000, 15000, 20000]);
  });

  it("collapses to one amount just under a $100 note", () => {
    expect(tenderSuggestions(9990)).toEqual([10000]);
  });

  it("is always more than the bill, in ascending order, with no repeats", () => {
    for (let due = 5; due <= 30_000; due += 5) {
      const s = tenderSuggestions(due);
      expect(s.length, String(due)).toBeGreaterThan(0);
      expect(new Set(s).size, String(due)).toBe(s.length);
      expect([...s].sort((a, b) => a - b), String(due)).toEqual(s);
      expect(s.every((c) => c > due && c % 500 === 0), String(due)).toBe(true);
    }
  });

  it("offers nothing when there is nothing to pay", () => {
    expect(tenderSuggestions(0)).toEqual([]);
    expect(tenderSuggestions(-500)).toEqual([]);
  });
});

describe("checkTender", () => {
  it("works out the change", () => {
    expect(checkTender("50", 3750)).toEqual({ state: "ok", givenCents: 5000, changeCents: 1250 });
    expect(checkTender("$40.00", 3750)).toEqual({ state: "ok", givenCents: 4000, changeCents: 250 });
    expect(checkTender("100", 5)).toEqual({ state: "ok", givenCents: 10000, changeCents: 9995 });
  });

  it("the exact amount is no change, not short", () => {
    expect(checkTender("37.50", 3750)).toEqual({ state: "ok", givenCents: 3750, changeCents: 0 });
    expect(checkTender(centsToField(3750), 3750)).toEqual({ state: "ok", givenCents: 3750, changeCents: 0 });
  });

  it("says how much is missing when it isn't enough", () => {
    expect(checkTender("20", 3750)).toEqual({ state: "short", givenCents: 2000, shortCents: 1750 });
    expect(checkTender("37.45", 3750)).toEqual({ state: "short", givenCents: 3745, shortCents: 5 });
    expect(checkTender("0", 3750)).toEqual({ state: "short", givenCents: 0, shortCents: 3750 });
  });

  it("says nothing while the field is empty", () => {
    expect(checkTender("", 3750)).toEqual({ state: "empty" });
    expect(checkTender("   ", 3750)).toEqual({ state: "empty" });
  });

  it("refuses what isn't dollars and cents, or isn't a 5c step", () => {
    for (const bad of ["abc", "5,00", "1.234", "-5", "."]) {
      expect(checkTender(bad, 3750).state, JSON.stringify(bad)).toBe("invalid");
    }
    expect(checkTender("40.02", 3750)).toEqual({ state: "invalid", error: "Cash comes in 5c steps. Check the amount." });
  });

  it("measures against the rounded cash amount, so change is always a 5c step", () => {
    // A $14.58 bill is $14.60 in cash.
    const due = cashDueCents(1458);
    expect(checkTender("20", due)).toEqual({ state: "ok", givenCents: 2000, changeCents: 540 });
    for (let bill = 1; bill <= 600; bill += 1) {
      const c = checkTender("50", cashDueCents(bill));
      expect(c.state === "ok" && c.changeCents % 5 === 0, String(bill)).toBe(true);
    }
  });
});

describe("tenderBlocksPayment", () => {
  it("holds the payment only for an amount that is wrong or not enough", () => {
    expect(tenderBlocksPayment(checkTender("", 3750))).toBe(false);
    expect(tenderBlocksPayment(checkTender("50", 3750))).toBe(false);
    expect(tenderBlocksPayment(checkTender("37.50", 3750))).toBe(false);
    expect(tenderBlocksPayment(checkTender("20", 3750))).toBe(true);
    expect(tenderBlocksPayment(checkTender("40.02", 3750))).toBe(true);
  });
});

describe("tenderLabel", () => {
  it("drops the cents on whole dollars", () => {
    expect(tenderLabel(4000)).toBe("$40");
    expect(tenderLabel(10000)).toBe("$100");
    expect(tenderLabel(3750)).toBe("$37.50");
  });
});
