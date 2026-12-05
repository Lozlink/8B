import { describe, expect, it } from "vitest";
import {
  billedLine,
  canOfferCombine,
  canTakeOff,
  combineCandidates,
  combinedHint,
  combinedIntoLine,
  combinedName,
  isOnAnotherBill,
  summaryNote,
  voidNeedsTakeOff,
} from "./combine-view";
import { discountBase, sessionBill } from "./bill-view";
import { makeSession } from "./session-fixture";
import type { CheckoutDTO, CombinedBillDTO } from "@/lib/domain/types";

const checkout = (status: CheckoutDTO["status"]): CheckoutDTO => ({
  id: "c1",
  attempt: 1,
  amountCents: 1000,
  status,
  cancelReason: null,
  createdAt: "",
  updatedAt: "",
});

const entry = (over: Partial<CombinedBillDTO> = {}): CombinedBillDTO => ({
  id: "x1",
  kind: "table",
  label: "Table 5",
  customerName: null,
  amountCents: 1800,
  gstCents: 164,
  billedMinutes: 40,
  ...over,
});

describe("canOfferCombine", () => {
  it("is offered on a stopped table bill or counter sale", () => {
    expect(canOfferCombine(makeSession())).toBe(true);
    expect(canOfferCombine(makeSession({ kind: "counter", currentTableId: null, label: "Counter sale" }))).toBe(true);
  });

  it("is not offered on a share of a split bill", () => {
    expect(canOfferCombine(makeSession({ kind: "part", splitOfId: "p" }))).toBe(false);
  });

  it("is not offered unless the bill is awaiting payment", () => {
    for (const status of ["running", "paused", "combined", "paid", "void"] as const) {
      expect(canOfferCombine(makeSession({ status }))).toBe(false);
    }
  });

  it("is not offered with nothing to pay or a card request live", () => {
    expect(canOfferCombine(makeSession({ totalCents: 0 }))).toBe(false);
    expect(canOfferCombine(makeSession({ checkout: checkout("PENDING") }))).toBe(false);
    expect(canOfferCombine(makeSession({ checkout: checkout("CANCELED") }))).toBe(true);
  });
});

describe("combineCandidates", () => {
  const me = makeSession({ id: "me", parts: [{ id: "part-1", amountCents: 500, customerName: null, status: "awaiting_payment", onTerminal: false }] });

  it("lists the other bills awaiting payment, in the order given", () => {
    const a = makeSession({ id: "a" });
    const b = makeSession({ id: "b", kind: "counter", label: "Counter sale", currentTableId: null });
    expect(combineCandidates(me, [a, me, b]).map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("leaves out this bill's own parts", () => {
    const byList = makeSession({ id: "part-1", kind: "part", splitOfId: "me" });
    const byParent = makeSession({ id: "part-2", kind: "part", splitOfId: "me" });
    expect(combineCandidates(me, [byList, byParent])).toEqual([]);
  });

  it("keeps a share of some other bill", () => {
    const share = makeSession({ id: "share", kind: "part", splitOfId: "other" });
    expect(combineCandidates(me, [share]).map((s) => s.id)).toEqual(["share"]);
  });

  it("leaves out bills with others on them, a card request live, or nothing to pay", () => {
    const hasOthers = makeSession({ id: "a", combined: [entry()] });
    const onTerminal = makeSession({ id: "b", checkout: checkout("IN_PROGRESS") });
    const nothing = makeSession({ id: "c", totalCents: 0 });
    const ok = makeSession({ id: "d", checkout: checkout("CANCELED") });
    expect(combineCandidates(me, [hasOthers, onTerminal, nothing, ok]).map((s) => s.id)).toEqual(["d"]);
  });

  it("leaves out anything not awaiting payment", () => {
    expect(combineCandidates(me, [makeSession({ id: "a", status: "combined" }), makeSession({ id: "b", status: "paid" })])).toEqual([]);
  });
});

describe("billedLine", () => {
  it("is the time billed on a table's bill", () => {
    expect(billedLine({ kind: "table", billedMinutes: 40 })).toBe("40 min billed");
  });

  it("is nothing for a counter sale, a share, or no time", () => {
    expect(billedLine({ kind: "counter", billedMinutes: 0 })).toBeNull();
    expect(billedLine({ kind: "part", billedMinutes: 0 })).toBeNull();
    expect(billedLine({ kind: "table", billedMinutes: null })).toBeNull();
  });
});

describe("combinedName", () => {
  it("adds the customer's name when there is one", () => {
    expect(combinedName(entry())).toBe("Table 5");
    expect(combinedName(entry({ customerName: "Sam" }))).toBe("Table 5 · Sam");
    expect(combinedName(entry({ customerName: "  " }))).toBe("Table 5");
  });
});

describe("canTakeOff", () => {
  const on = makeSession({ combined: [entry()] });

  it("is offered while the bill is unpaid with nothing live on the Terminal", () => {
    expect(canTakeOff(on)).toBe(true);
    expect(canTakeOff({ ...on, checkout: checkout("CANCELED") })).toBe(true);
  });

  it("is not offered with a card request live, once paid, or with nothing on the bill", () => {
    expect(canTakeOff({ ...on, checkout: checkout("PENDING") })).toBe(false);
    expect(canTakeOff({ ...on, status: "paid" })).toBe(false);
    expect(canTakeOff(makeSession())).toBe(false);
  });
});

describe("combinedHint", () => {
  it("names one or two bills and counts more", () => {
    expect(combinedHint(makeSession())).toBeNull();
    expect(combinedHint(makeSession({ combined: [entry()] }))).toBe("+ Table 5");
    expect(combinedHint(makeSession({ combined: [entry(), entry({ id: "x2", kind: "counter", label: "Counter sale" })] }))).toBe(
      "+ Table 5, Counter sale",
    );
    expect(combinedHint(makeSession({ combined: [entry(), entry({ id: "x2" }), entry({ id: "x3" })] }))).toBe("+ 3 other bills");
  });
});

describe("summaryNote", () => {
  it("is empty for a plain bill", () => {
    const s = makeSession();
    expect(summaryNote(sessionBill(s)!, s)).toBeNull();
  });

  it("says a bill is on this one", () => {
    const s = makeSession({ totalCents: 4300, combinedCents: 1800, combined: [entry()] });
    expect(summaryNote(sessionBill(s)!, s)).toBe("+ Table 5");
  });

  it("puts the hint after the discount and the part paid separately", () => {
    const s = makeSession({ totalCents: 2000, splitOffCents: 500, combinedCents: 1800, combined: [entry()] });
    expect(summaryNote(sessionBill(s)!, s)).toBe("−$5.00 paid separately · + Table 5");
  });
});

describe("a bill on another bill", () => {
  const into = { id: "b", label: "Table 3", customerName: null };

  it("says where it is while unpaid, and that it was paid there once paid", () => {
    expect(combinedIntoLine(makeSession({ status: "combined", combinedInto: into }))).toBe("On the bill for Table 3");
    expect(combinedIntoLine(makeSession({ status: "paid", combinedInto: { ...into, customerName: "Sam" } }))).toBe(
      "Paid on the bill for Table 3 · Sam",
    );
  });

  it("says nothing about a bill that is not on another", () => {
    expect(combinedIntoLine(makeSession())).toBeNull();
    expect(combinedIntoLine(makeSession({ status: "paid" }))).toBeNull();
    expect(isOnAnotherBill(makeSession({ status: "paid" }))).toBe(false);
    expect(isOnAnotherBill(makeSession({ status: "combined", combinedInto: into }))).toBe(true);
  });
});

describe("voidNeedsTakeOff", () => {
  it("a bill with others on it has them taken off before it is voided", () => {
    expect(voidNeedsTakeOff(makeSession())).toBe(false);
    expect(voidNeedsTakeOff(makeSession({ totalCents: 4300, combinedCents: 1800, combined: [entry()] }))).toBe(true);
    // exactly what they brought is left: they can still all come off
    expect(voidNeedsTakeOff(makeSession({ totalCents: 1800, combinedCents: 1800, combined: [entry()] }))).toBe(true);
  });

  it("but not once shares split off it have taken more than its own lines: they can't come off, so Void is offered", () => {
    expect(voidNeedsTakeOff(makeSession({ totalCents: 1300, splitOffCents: 3000, combinedCents: 1800, combined: [entry()] }))).toBe(false);
  });

  it("its own lines are judged with the discount worked out on them alone, as taking the bills off would leave it", () => {
    const tenPercent = { discountId: "d", name: "Members", kind: "percent" as const, value: 1000, byName: "Sam" };
    // Own table time 2500, 1800 on it: 10% of 4300 = 430 off. 2300 split off, so 1570 is left.
    const s = makeSession({
      totalCents: 1570,
      splitOffCents: 2300,
      combinedCents: 1800,
      combined: [entry()],
      discount: { ...tenPercent, cents: 430 },
    });
    expect(sessionBill(s)?.tableCents).toBe(2500);
    // Taken off, the bill would be 2500 − 250 = 2250: less than the 2300 already split off.
    expect(voidNeedsTakeOff(s)).toBe(false);
    // With 2200 split off instead it would still hold, so the bills come off first.
    expect(voidNeedsTakeOff({ ...s, totalCents: 1670, splitOffCents: 2200 })).toBe(true);
  });
});

describe("a discount on a bill with others on it", () => {
  const tenPercent = { discountId: "d", name: "Members", kind: "percent" as const, value: 1000, byName: "Sam" };

  it("comes off the whole bill: the rows add up, and the next discount would be worked out on the whole", () => {
    // Table 2500 + Table 5's 2500 on it = 5000, 10% = 500 off.
    const s = makeSession({
      totalCents: 4500,
      combinedCents: 2500,
      combined: [entry({ amountCents: 2500, gstCents: 227 })],
      discount: { ...tenPercent, cents: 500 },
    });
    const bill = sessionBill(s);
    expect(bill).toMatchObject({ tableCents: 2500, itemsCents: 0, combinedCents: 2500, discountCents: 500, totalCents: 4500 });
    expect(bill ? bill.tableCents + bill.itemsCents + bill.combinedCents - bill.discountCents - bill.splitOffCents : null).toBe(4500);
    expect(bill ? discountBase(bill) : null).toBe(5000);
    // GST: nine tenths of each side is left. Own 2250 → 205; the other bill's 227 × 2250/2500 → 204.
    expect(bill?.gstCents).toBe(205 + 204);
  });

  it("without bills on it the base is table time plus items, as it always was", () => {
    const bill = sessionBill(makeSession({ totalCents: 2250, discount: { ...tenPercent, cents: 250 } }));
    expect(bill ? discountBase(bill) : null).toBe(2500);
  });
});
