import { describe, expect, it } from "vitest";
import { GOOGLE_CLIENT_ENV_KEYS, e2eServerEnv } from "./server-env";

describe("e2eServerEnv", () => {
  it("blanks every Google client value set in the surrounding shell", () => {
    const env = e2eServerEnv({
      GOOGLE_CLIENT_ID: "real-id",
      GOOGLE_CLIENT_SECRET: "real-secret",
    });
    for (const key of GOOGLE_CLIENT_ENV_KEYS) expect(env[key]).toBe("");
  });

  it("covers the client id and the client secret", () => {
    expect(GOOGLE_CLIENT_ENV_KEYS).toEqual(
      expect.arrayContaining(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]),
    );
  });

  it("blanks the values even when the shell sets nothing", () => {
    expect(e2eServerEnv({}).GOOGLE_CLIENT_ID).toBe("");
  });

  it("never passes on a pinned demo clock", () => {
    expect(e2eServerEnv({ DEMO_NOW: "2026-11-28T02:35:00Z" }).DEMO_NOW).toBe("");
  });

  it("keeps the other server settings", () => {
    const env = e2eServerEnv({}, { LOG_LEVEL: "warn" });
    expect(env.LOG_LEVEL).toBe("warn");
  });

  it("never lets extra settings put a Google client value back", () => {
    const env = e2eServerEnv({}, { GOOGLE_CLIENT_ID: "x" });
    expect(env.GOOGLE_CLIENT_ID).toBe("");
  });
});
