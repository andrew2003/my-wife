import { describe, expect, it } from "vitest";
import { GoogleCallbackQuerySchema, SignInErrorCodeSchema } from "../src";

describe("SignInErrorCodeSchema", () => {
  const table: [string, boolean][] = [
    ["identity.not_allowed", true],
    ["identity.account_unavailable", true],
    ["identity.sign_in_cancelled", true],
    ["identity.sign_in_failed", true],
    ["identity.invalid_credentials", false],
    ["not_allowed", false],
    ["", false],
  ];
  it.each(table)("%s", (value, ok) => {
    expect(SignInErrorCodeSchema.safeParse(value).success).toBe(ok);
  });
});

describe("GoogleCallbackQuerySchema", () => {
  const table: [string, unknown, boolean][] = [
    ["code and state", { code: "4/abc", state: "s1" }, true],
    ["error and state", { error: "access_denied", state: "s1" }, true],
    ["code, state and error", { code: "c", state: "s", error: "e" }, true],
    ["state only", { state: "s" }, false],
    ["missing state", { code: "c" }, false],
    ["empty code", { code: "", state: "s" }, false],
    ["empty state", { code: "c", state: "" }, false],
    ["empty object", {}, false],
  ];
  it.each(table)("%s", (_name, value, ok) => {
    expect(GoogleCallbackQuerySchema.safeParse(value).success).toBe(ok);
  });
});
