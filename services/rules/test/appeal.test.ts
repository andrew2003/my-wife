import { describe, expect, it } from "vitest";
import * as rules from "../src/index";
import { InMemoryPenaltyStore } from "../src/penalty";

// The appeal subsystem is gone (docs/spec/12-rules.md: "There is no separate appeal with its
// own window"). These tests pin the removal so it does not creep back.
describe("the appeal subsystem is removed from rules", () => {
  it("exports no appeal service or store", () => {
    expect(
      Object.keys(rules).filter((k) => /appeal/i.test(k) && !/^computeFinalAppealEnd$/.test(k)),
    ).toEqual([]);
  });

  it("the penalty ledger has no appeal hold, release or reversal", () => {
    const store = new InMemoryPenaltyStore() as unknown as Record<string, unknown>;
    for (const name of ["holdForAppeal", "releaseAppealHold", "reverse"]) {
      expect(store[name]).toBeUndefined();
    }
  });
});
