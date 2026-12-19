import { describe, expect, it } from "vitest";
import { NextCycleDraftResponseSchema } from "../src";

const cycle = {
  id: "c2",
  sequence: 2,
  weeks: 4,
  firstDay: "2026-12-14",
  state: "draft",
  openedAt: null,
  closedAt: null,
  commitmentId: null,
};

describe("NextCycleDraftResponseSchema (POST /budget/cycles/next-draft, ADR 0125)", () => {
  it.each([
    ["the drafted cycle", { ok: true, data: { cycle } }],
    ["a refusal", { ok: false, error: { code: "budget.next_cycle_too_early" } }],
  ])("accepts %s", (_name, body) => {
    expect(NextCycleDraftResponseSchema.parse(body)).toEqual(body);
  });

  it("rejects an answer without a cycle", () => {
    expect(NextCycleDraftResponseSchema.safeParse({ ok: true, data: {} }).success).toBe(false);
  });
});
