import { describe, expect, it } from "vitest";
import { loyaltyFaqItem, rewardPhrase } from "./content";

describe("the loyalty answer in the FAQ", () => {
  const on = { on: true, visits: 10, rewardName: "Free hour" };

  it("reads the visits and the reward from the settings", () => {
    expect(loyaltyFaqItem(on)).toEqual({
      question: "Do regulars get anything?",
      answer: "Every 10 visits earns you a free hour. Give us your mobile number at the counter.",
    });
    expect(loyaltyFaqItem({ ...on, visits: 8, rewardName: "Extra hour" })?.answer).toBe(
      "Every 8 visits earns you an extra hour. Give us your mobile number at the counter.",
    );
  });

  it("isn't there while loyalty is off", () => {
    expect(loyaltyFaqItem({ ...on, on: false })).toBeNull();
    expect(loyaltyFaqItem({ ...on, rewardName: "  " })).toBeNull();
  });
});

describe("the reward's name in a sentence", () => {
  it("takes a or an", () => {
    expect(rewardPhrase("Free hour")).toBe("a free hour");
    expect(rewardPhrase("Extra hour")).toBe("an extra hour");
    expect(rewardPhrase("Hour on us")).toBe("an hour on us");
    expect(rewardPhrase("Unlimited hour")).toBe("an unlimited hour");
    expect(rewardPhrase("Uni discount")).toBe("a uni discount");
  });

  it("leaves an amount as it is", () => {
    expect(rewardPhrase("$25 off")).toBe("$25 off");
    expect(rewardPhrase("50% off")).toBe("50% off");
  });

  it("keeps capitals that mean something", () => {
    expect(rewardPhrase("BYO cue night")).toBe("a BYO cue night");
  });
});
