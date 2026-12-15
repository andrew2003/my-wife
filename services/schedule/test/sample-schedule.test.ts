import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

/** The sample schedule is gone: the timetable sheet starts empty (see timetable-rows.test.ts) (docs/spec/20-schedule.md 1a). */
describe("sample schedule removed", () => {
  it("serves no sample schedule and consumes no onboarding step", async () => {
    const app = await createApp(config, { now: () => new Date("2026-11-26T08:00:00Z") });
    const get = await app.inject({
      method: "GET",
      url: "/sample-schedule",
      headers: { "x-user-id": "u1" },
    });
    expect(get.statusCode).toBe(404);
    const post = await app.inject({
      method: "POST",
      url: "/events/onboarding-step-completed",
      payload: {},
    });
    expect(post.statusCode).toBe(404);
  });
});
