import { describe, expect, it } from "vitest";
import { SettingKeySchema, SETTINGS, validateSettingValue } from "../src";

describe("notify.todo_digest_enabled (ADR 0123)", () => {
  it("is a user setting of notify, on by default", () => {
    const key = SettingKeySchema.parse("notify.todo_digest_enabled");
    expect(SETTINGS[key]).toMatchObject({ default: true, scope: "user", owner: "notify" });
  });

  it("accepts only booleans", () => {
    expect(validateSettingValue("notify.todo_digest_enabled", false).success).toBe(true);
    expect(validateSettingValue("notify.todo_digest_enabled", "false").success).toBe(false);
  });
});
