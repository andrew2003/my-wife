import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  GiveReasonResponseSchema,
  HeartbeatResponseSchema,
  MonitorBreakResponseSchema,
  MonitorEndSessionResponseSchema,
  MonitorStartSessionResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const T0 = Date.parse("2026-12-18T03:00:00.000Z");

describe("focus routes answer their contract schema", () => {
  it("start, heartbeat, break start and end, reason, end", async () => {
    const app = await createApp(config, {
      now: () => new Date(T0),
      readSettings: async () => ({}),
    });
    const post = (url: string, payload: object) =>
      app.inject({ method: "POST", url, headers: { "x-user-id": "u1" }, payload });

    const start = await post("/sessions/start", { taskId: "t1", profile: "camera", deviceId: "d" });
    expect(MonitorStartSessionResponseSchema.safeParse(start.json()).success).toBe(true);
    const sessionId = start.json().data.sessionId as string;

    const beat = await post("/heartbeat", {
      sessionId,
      sentAt: new Date(T0).toISOString(),
      events: [],
    });
    expect(HeartbeatResponseSchema.safeParse(beat.json()).success).toBe(true);

    const bs = await post("/breaks/start", { sessionId });
    expect(bs.statusCode).toBe(200);
    expect(MonitorBreakResponseSchema.safeParse(bs.json()).success).toBe(true);
    const be = await post("/breaks/end", { sessionId });
    expect(MonitorBreakResponseSchema.safeParse(be.json()).success).toBe(true);
    const refused = await post("/breaks/end", { sessionId: "nope" });
    expect(MonitorBreakResponseSchema.safeParse(refused.json()).success).toBe(true);

    const noTicket = await post("/reasons", { ticketId: "nope", kind: "water" });
    expect(GiveReasonResponseSchema.safeParse(noTicket.json()).success).toBe(true);

    const end = await post(`/sessions/${sessionId}/end`, {});
    expect(MonitorEndSessionResponseSchema.safeParse(end.json()).success).toBe(true);
  });
});
