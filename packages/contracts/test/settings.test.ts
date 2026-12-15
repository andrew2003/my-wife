import { describe, expect, it } from "vitest";
import { SETTINGS } from "../src/settings/registry";

describe("loosening.effective_from", () => {
  it("is an admin-scope setting (ADR 0037)", () => {
    expect(SETTINGS["loosening.effective_from"].scope).toBe("admin");
    expect(SETTINGS["loosening.effective_from"].default).toBe("next_week");
  });
});
