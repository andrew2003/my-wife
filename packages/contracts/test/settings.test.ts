import { describe, expect, it } from "vitest";
import { SETTINGS } from "../src/settings/registry";

describe("loosening.effective_from", () => {
  it("is an admin-scope setting (ADR 0037)", () => {
    expect(SETTINGS["loosening.effective_from"].scope).toBe("admin");
    expect(SETTINGS["loosening.effective_from"].default).toBe("next_week");
  });
});

describe("CellEditResponseSchema offer", () => {
  it("accepts a refused edit offered for the next cycle and rejects other offers", async () => {
    const { CellEditResponseSchema } = await import("../src/sync/api");
    const ok = (data: object) => CellEditResponseSchema.safeParse({ ok: true, data }).success;
    expect(ok({ status: "rejected", reason: "locked_cell", offer: "next_cycle" })).toBe(true);
    expect(ok({ status: "applied" })).toBe(true);
    expect(ok({ status: "rejected", offer: "now" })).toBe(false);
  });
});
