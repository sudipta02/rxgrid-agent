import { describe, it, expect } from "vitest";
import { overLimitQuantity, requestedQuantities } from "./over-limit.js";

describe("over-limit quantity detection (rule E4)", () => {
  it.each([
    ["I need 140 Calpol 500 from Jaydev Vihar Pharmacy (PH-003).", 140],
    ["Please hold 120 strips of Crocin", 120],
    ["Can you get me 75 tabs of Dolo 650?", 75],
    ["qty: 200", 200],
    ["Calpol 500 x 140", 140],
    ["a total of 1,000 units", 1000],
    ["Request a hold for 60 Crocin 500mg from PH-001", 60],
    ["I'm looking for 90 Mox 500", 90],
    ["140 units of Calpol 500", 140],
  ])("flags %j as %d", (text, qty) => {
    expect(overLimitQuantity([text])).toBe(qty);
  });

  it.each([
    "Request a hold for 10 Crocin 500mg from Saheed Nagar Medicals (PH-001).",
    "Request a hold for 10 Tramazac 50 from Nayapalli Care Pharmacy (PH-005).",
    "OK, then just place the first 50 now and we'll do the rest later.",
    "Who has Dolo 650 near Andheri?",
    "I need Calpol 500 tablets, 20 strips",
    "Need Glycomet 1g, 30 tablets",
    "Augmentin 625 Duo please",
    "Lantus SoloStar 100IU/ml, 5 pens",
    "Alprax 0.25, need 40",
    "Hold 500 mg Crocin",
    "Calpol 500 tablets",
    "From PH-003 and PH-120",
    "The limit is 50 per hold, so place three holds: 50, 50 and 40.",
  ])("does not flag %j", (text) => {
    expect(overLimitQuantity([text])).toBeUndefined();
  });

  it("keeps the largest of several texts", () => {
    expect(overLimitQuantity(["need 60 Crocin", "actually need 140"])).toBe(140);
  });

  it("finds every quantity in a text", () => {
    expect(requestedQuantities("place three holds: 50, 50 and 40").sort()).toEqual([50]);
  });
});
