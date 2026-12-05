import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import {
  COUNTED_TODAY_NOTE,
  checkAdjust,
  checkMemberEdit,
  checkMemberName,
  checkSettingsForm,
  cleanPhoneDigits,
  discountPresentName,
  groupPhoneTyping,
  memberLine,
  paidToastFromSession,
  phoneMaxDigits,
  rewardsDialogApplies,
  rewardsRow,
  sameSettings,
  settingsForm,
  signedDelta,
} from "./loyalty-view";
import { makeSession } from "./session-fixture";
import type { LoyaltyMemberDTO, LoyaltySettingsDTO, SessionLoyaltyDTO } from "@/lib/domain/types";

const settings: LoyaltySettingsDTO = { on: true, visits: 10, minMinutes: 60, rewardName: "Free hour", rewardCents: 2500 };

function member(over: Partial<LoyaltyMemberDTO> = {}): LoyaltyMemberDTO {
  return { id: "m-1", name: "Sam", phoneMasked: "04xx xxx 123", balance: 7, target: 10, rewardsReady: 0, countedToday: false, ...over };
}

function onBill(over: Partial<SessionLoyaltyDTO> = {}, m: Partial<LoyaltyMemberDTO> = {}): SessionLoyaltyDTO {
  return { member: member(m), rewardOnBill: false, outcome: null, ...over };
}

describe("rewardsRow", () => {
  it("is hidden while loyalty is off", () => {
    expect(rewardsRow(makeSession(), { ...settings, on: false })).toEqual({ kind: "hidden" });
    expect(rewardsRow(makeSession(), null)).toEqual({ kind: "hidden" });
  });

  it("is hidden on a counter sale and a share of a split bill", () => {
    expect(rewardsRow(makeSession({ kind: "counter" }), settings).kind).toBe("hidden");
    expect(rewardsRow(makeSession({ kind: "part" }), settings).kind).toBe("hidden");
  });

  it("is hidden once the bill is paid or void", () => {
    expect(rewardsRow(makeSession({ status: "paid", loyalty: onBill() }), settings).kind).toBe("hidden");
    expect(rewardsRow(makeSession({ status: "void" }), settings).kind).toBe("hidden");
  });

  it("is hidden on a bill that is on another bill", () => {
    expect(rewardsRow(makeSession({ status: "combined" }), settings).kind).toBe("hidden");
  });

  it("offers Add on a running, paused or stopped table with nobody on it", () => {
    for (const status of ["running", "paused", "awaiting_payment"] as const) {
      expect(rewardsRow(makeSession({ status }), settings)).toEqual({ kind: "empty" });
    }
  });

  it("names the member with their progress", () => {
    const v = rewardsRow(makeSession({ loyalty: onBill() }), settings);
    expect(v).toEqual({ kind: "member", memberName: "Sam", title: "Sam · 7 of 10", ready: null, onBill: null, countedToday: null });
  });

  it("offers the reward when one is ready and it isn't on this bill", () => {
    const v = rewardsRow(makeSession({ loyalty: onBill({}, { balance: 10, rewardsReady: 1 }) }), settings);
    expect(v).toMatchObject({ ready: "Free hour ready", onBill: null });
  });

  it("says the reward is on the bill instead of offering it again", () => {
    const v = rewardsRow(makeSession({ loyalty: onBill({ rewardOnBill: true }, { balance: 10, rewardsReady: 0 }) }), settings);
    expect(v).toMatchObject({ ready: null, onBill: "Free hour on this bill" });
  });

  it("notes a visit already counted today, unless the reward is on the bill", () => {
    expect(rewardsRow(makeSession({ loyalty: onBill({}, { countedToday: true }) }), settings)).toMatchObject({
      countedToday: COUNTED_TODAY_NOTE,
    });
    expect(
      rewardsRow(makeSession({ loyalty: onBill({ rewardOnBill: true }, { countedToday: true, balance: 10 }) }), settings),
    ).toMatchObject({ countedToday: null });
  });

  it("uses the reward's name from the settings", () => {
    const v = rewardsRow(makeSession({ loyalty: onBill({}, { balance: 10, rewardsReady: 1 }) }), { on: true, rewardName: "Free game" });
    expect(v).toMatchObject({ ready: "Free game ready" });
  });
});

describe("memberLine", () => {
  it("reads a negative balance as 0", () => {
    expect(memberLine({ name: "Jo", balance: -2, target: 10 })).toBe("Jo · 0 of 10");
  });
});

describe("paidToastFromSession", () => {
  it("says nothing before the bill is paid or when paying did nothing", () => {
    expect(paidToastFromSession(makeSession({ loyalty: onBill({ outcome: "visit" }) }), settings)).toBeNull();
    expect(paidToastFromSession(makeSession({ status: "paid", loyalty: null }), settings)).toBeNull();
    expect(paidToastFromSession(makeSession({ status: "paid", loyalty: onBill({ outcome: null }) }), settings)).toBeNull();
  });

  it("builds the paid message from the bill's member and the settings", () => {
    const s = makeSession({ status: "paid", loyalty: onBill({ outcome: "visit" }, { balance: 8 }) });
    expect(paidToastFromSession(s, settings)).toBe("Visit 8 of 10 counted for Sam.");
    const redeemed = makeSession({ status: "paid", loyalty: onBill({ outcome: "redeemed", rewardOnBill: true }, { balance: 0 }) });
    expect(paidToastFromSession(redeemed, settings)).toBe("Free hour used.");
  });
});

describe("discountPresentName", () => {
  it("reads the discount's name from a discount_present conflict", () => {
    expect(discountPresentName(new ApiError(409, "discount_present", "x", { name: "10% staff discount" }))).toBe("10% staff discount");
  });
  it("falls back when the name is missing", () => {
    expect(discountPresentName(new ApiError(409, "discount_present", "x"))).toBe("the discount on this bill");
  });
  it("is null for anything else", () => {
    expect(discountPresentName(new ApiError(409, "reward_not_ready", "x"))).toBeNull();
    expect(discountPresentName(new Error("x"))).toBeNull();
  });
});

describe("typing a mobile", () => {
  it("takes 10 digits, or 11 with the country code", () => {
    expect(phoneMaxDigits("04")).toBe(10);
    expect(phoneMaxDigits("61")).toBe(11);
    expect(cleanPhoneDigits("0412 345 6789")).toBe("0412345678");
    expect(cleanPhoneDigits("+61 412 345 6789")).toBe("61412345678");
  });

  it("groups the digits as they are typed", () => {
    expect(groupPhoneTyping("")).toBe("");
    expect(groupPhoneTyping("04")).toBe("04");
    expect(groupPhoneTyping("04123")).toBe("0412 3");
    expect(groupPhoneTyping("0412345")).toBe("0412 345");
    expect(groupPhoneTyping("0412345678")).toBe("0412 345 678");
    expect(groupPhoneTyping("61412345678")).toBe("61 412 345 678");
  });
});

describe("checkMemberName", () => {
  it("trims and squeezes spaces, and is quiet while empty", () => {
    expect(checkMemberName("  Sam  ")).toEqual({ ok: true, name: "Sam" });
    expect(checkMemberName("Mary  Jo")).toEqual({ ok: true, name: "Mary Jo" });
    expect(checkMemberName("   ")).toEqual({ ok: false, error: null });
    expect(checkMemberName("x".repeat(41)).ok).toBe(false);
  });
});

describe("settings form", () => {
  it("round-trips the settings", () => {
    const f = settingsForm(settings);
    expect(f).toEqual({ on: true, visits: "10", minMinutes: "60", rewardName: "Free hour", rewardValue: "25.00" });
    const c = checkSettingsForm(f);
    expect(c.ok && sameSettings(c.settings, settings)).toBe(true);
  });

  it("refuses values outside the server's limits", () => {
    const f = settingsForm(settings);
    expect(checkSettingsForm({ ...f, visits: "1" }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, visits: "51" }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, visits: "2.5" }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, minMinutes: "601" }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, minMinutes: "0" }).ok).toBe(true);
    expect(checkSettingsForm({ ...f, rewardName: "  " }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, rewardValue: "0.99" }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, rewardValue: "1000.01" }).ok).toBe(false);
    expect(checkSettingsForm({ ...f, rewardValue: "1000" }).ok).toBe(true);
  });
});

describe("checkAdjust", () => {
  it("adds or takes away a whole number of visits", () => {
    expect(checkAdjust("add", "3")).toEqual({ ok: true, delta: 3 });
    expect(checkAdjust("remove", "3")).toEqual({ ok: true, delta: -3 });
    expect(checkAdjust("add", "")).toEqual({ ok: false, error: null });
    expect(checkAdjust("add", "0").ok).toBe(false);
    expect(checkAdjust("add", "1001").ok).toBe(false);
    expect(checkAdjust("add", "-2").ok).toBe(false);
  });
});

describe("checkMemberEdit", () => {
  it("sends only what changed", () => {
    expect(checkMemberEdit("Sam", "Samantha", "")).toEqual({ ok: true, changes: { name: "Samantha" } });
    expect(checkMemberEdit("Sam", "Sam", "0412 345 678")).toEqual({ ok: true, changes: { phone: "0412345678" } });
    expect(checkMemberEdit("Sam", "Sam", "")).toEqual({ ok: false, error: null });
  });
  it("refuses a number that isn't a mobile, and an empty name", () => {
    expect(checkMemberEdit("Sam", "Sam", "02 9999 9999").ok).toBe(false);
    expect(checkMemberEdit("Sam", " ", "")).toMatchObject({ ok: false });
  });
});

describe("signedDelta", () => {
  it("signs the number with a real minus", () => {
    expect(signedDelta(1)).toBe("+1");
    expect(signedDelta(-10)).toBe("−10");
    expect(signedDelta(0)).toBe("0");
  });
});

describe("rewardsDialogApplies", () => {
  const sam = makeSession({ loyalty: onBill() });
  const jo = makeSession({ loyalty: onBill({}, { id: "m-jo", name: "Jo" }) });

  it("keeps Add only while the bill still has nobody on it", () => {
    expect(rewardsDialogApplies({ kind: "add", memberId: null }, makeSession(), settings)).toBe(true);
    expect(rewardsDialogApplies({ kind: "add", memberId: null }, sam, settings)).toBe(false);
  });

  it("keeps Remove only for the member it was opened for", () => {
    expect(rewardsDialogApplies({ kind: "remove", memberId: "m-1" }, sam, settings)).toBe(true);
    expect(rewardsDialogApplies({ kind: "remove", memberId: "m-1" }, jo, settings)).toBe(false);
    expect(rewardsDialogApplies({ kind: "remove", memberId: "m-1" }, makeSession(), settings)).toBe(false);
  });

  it("keeps Replace only while that member's reward is still ready", () => {
    const ready = makeSession({ loyalty: onBill({}, { balance: 10, rewardsReady: 1 }) });
    const d = { kind: "replace" as const, memberId: "m-1", discountName: "Staff" };
    expect(rewardsDialogApplies(d, ready, settings)).toBe(true);
    expect(rewardsDialogApplies(d, sam, settings)).toBe(false);
    expect(rewardsDialogApplies(d, makeSession({ loyalty: onBill({ rewardOnBill: true }, { balance: 10 }) }), settings)).toBe(false);
  });

  it("closes everything once the row is gone (paid, or loyalty switched off)", () => {
    expect(rewardsDialogApplies({ kind: "remove", memberId: "m-1" }, makeSession({ status: "paid", loyalty: onBill() }), settings)).toBe(false);
    expect(rewardsDialogApplies({ kind: "add", memberId: null }, makeSession(), { ...settings, on: false })).toBe(false);
  });
});
