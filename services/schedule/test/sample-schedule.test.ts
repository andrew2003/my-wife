import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

/**
 * The old read-only sample schedule is gone. The day template is now written into the timetable
 * sheet (day-template.test.ts), and the event arrives over NATS, not over an HTTP route.
 */
describe("sample schedule removed", () => {
  it("serves no sample schedule and has no HTTP event route", async () => {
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
