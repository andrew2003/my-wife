import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CurrentWeekResponseSchema } from "@my-wife/contracts";
import { createApp, createMemoryPlanStore, seedDemoWeek } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

describe("GET /weeks/current against CurrentWeekResponseSchema", () => {
  it("the 200 response parses with the schema", async () => {
    const planStore = createMemoryPlanStore();
    seedDemoWeek({ store: planStore, userId: "u1", firstDay: "2026-11-23", newId: () => "w1" });
    const app = await createApp(config, { planStore });
    const res = await app.inject({ method: "GET", url: "/weeks/current", headers: H });
    expect(res.statusCode).toBe(200);
    const parsed = CurrentWeekResponseSchema.safeParse(res.json());
    expect(parsed.success, parsed.error?.message).toBe(true);
  });

  it("the 404 follows the common error shape", async () => {
    const app = await createApp(config, { planStore: createMemoryPlanStore() });
    const res = await app.inject({ method: "GET", url: "/weeks/current", headers: H });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, error: { code: "schedule.week_not_found" } });
    expect(CurrentWeekResponseSchema.safeParse(res.json()).success).toBe(true);
  });
});
