import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ActiveSessionResponseSchema,
  GetSessionResponseSchema,
  StopSessionResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

describe("focus session routes answer their contract schema", () => {
  it("active, get and stop, and the refusals", async () => {
    const app = await createApp(config, {
      now: () => new Date("2026-11-23T08:00:00.000Z"),
      readSettings: async () => ({}),
    });
    const created = await app.inject({
      method: "POST",
      url: "/tasks",
      headers: H,
      payload: { title: "Write", day: "2026-11-23", kind: "desk", monitoringProfile: "none" },
    });
    const taskId = created.json().data.task.id as string;
    const started = await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: H,
      payload: { taskId, durationMinutes: 50 },
    });
    const id = started.json().data.session.id as string;

    const active = await app.inject({
      method: "GET",
      url: `/sessions/active?taskId=${taskId}`,
      headers: H,
    });
    expect(ActiveSessionResponseSchema.safeParse(active.json()).success).toBe(true);
    const none = await app.inject({ method: "GET", url: "/sessions/active?taskId=zz", headers: H });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({ ok: true, data: { session: null } });
    expect(ActiveSessionResponseSchema.safeParse(none.json()).success).toBe(true);
    const unnamed = await app.inject({ method: "GET", url: "/sessions/active", headers: H });
    expect(unnamed.json()).toEqual({ ok: true, data: { session: null } });
    const unknown = await app.inject({ method: "GET", url: "/sessions/zz", headers: H });
    expect(unknown.statusCode).toBe(404);
    const get = await app.inject({ method: "GET", url: `/sessions/${id}`, headers: H });
    expect(GetSessionResponseSchema.safeParse(get.json()).success).toBe(true);
    const stop = await app.inject({ method: "POST", url: `/sessions/${id}/stop`, headers: H });
    expect(StopSessionResponseSchema.safeParse(stop.json()).success).toBe(true);
  });
});
