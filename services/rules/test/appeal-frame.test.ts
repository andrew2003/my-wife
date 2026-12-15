import { describe, expect, it } from "vitest";
import { ConsentKindSchema } from "@my-wife/contracts";
import * as rules from "../src/index";

// The vision frame store held the single frame of an appeal. Without appeals nothing in
// rules stores an image (principle 5: images are never stored).
describe("the vision frame store is removed from rules", () => {
  it("exports no frame store", () => {
    expect(Object.keys(rules).filter((k) => /frame/i.test(k))).toEqual([]);
  });

  it("the rules package no longer needs the vision_frame consent", () => {
    expect(ConsentKindSchema.options).toContain("vision_frame");
    expect(Object.keys(rules).filter((k) => /consent/i.test(k))).toEqual([]);
  });
});
