import { describe, expect, it } from "vitest";
import { e2eClockStart } from "./e2e-clock";

describe("e2eClockStart", () => {
  it.each([
    ["2026-11-27T17:00:00Z", "2026-11-28T02:35:00.000Z"],
    ["2026-11-27T17:18:00Z", "2026-11-28T02:35:00.000Z"],
    ["2026-11-28T02:35:00Z", "2026-11-28T02:35:00.000Z"],
    ["2026-11-28T16:59:59Z", "2026-11-28T02:35:00.000Z"],
    ["2026-11-28T17:00:00Z", "2026-11-29T02:35:00.000Z"],
  ])("starts a run at %s on the same local day at 09:35", (at, expected) => {
    expect(e2eClockStart(new Date(at))).toBe(expected);
  });
});
