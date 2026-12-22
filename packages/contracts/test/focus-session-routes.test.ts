import { describe, expect, it } from "vitest";
import {
  ActiveSessionResponseSchema,
  GetSessionResponseSchema,
  GiveReasonResponseSchema,
  HeartbeatResponseSchema,
  MonitorBreakResponseSchema,
  MonitorEndSessionResponseSchema,
  StopSessionResponseSchema,
} from "../src";

const T = "2026-12-18T03:00:00.000Z";
const session = {
  id: "s1",
  taskId: "t1",
  startedAt: T,
  durationMinutes: 25,
  endedAt: null,
  plannedEndAt: T,
  remainingSeconds: 10,
  phase: "work",
  monitoringPaused: false,
  break: null,
  pause: null,
  serverNow: T,
};

describe("schedule focus session responses", () => {
  for (const [name, schema] of [
    ["active", ActiveSessionResponseSchema],
    ["get", GetSessionResponseSchema],
    ["stop", StopSessionResponseSchema],
  ] as const) {
    it(`${name} accepts a session and a refusal, and rejects a missing session`, () => {
      expect(schema.safeParse({ ok: true, data: { session } }).success).toBe(true);
      expect(
        schema.safeParse({ ok: false, error: { code: "schedule.session_not_found" } }).success,
      ).toBe(true);
      expect(schema.safeParse({ ok: true, data: {} }).success).toBe(false);
    });
  }
});

describe("no running session", () => {
  const none = { ok: true, data: { session: null } };
  it("is a normal answer of active only", () => {
    expect(ActiveSessionResponseSchema.safeParse(none).success).toBe(true);
    expect(GetSessionResponseSchema.safeParse(none).success).toBe(false);
    expect(StopSessionResponseSchema.safeParse(none).success).toBe(false);
  });
});

describe("monitor focus responses", () => {
  it("end answers the session id and end time", () => {
    const ok = (data: unknown) => MonitorEndSessionResponseSchema.safeParse({ ok: true, data });
    expect(ok({ sessionId: "s1", endedAt: T }).success).toBe(true);
    expect(ok({ sessionId: "s1" }).success).toBe(false);
  });

  it("a break start or end answers the break id and the allowed end", () => {
    const ok = (data: unknown) => MonitorBreakResponseSchema.safeParse({ ok: true, data });
    expect(ok({ breakId: "b1", allowedUntil: T }).success).toBe(true);
    expect(ok({ breakId: "b1" }).success).toBe(false);
  });

  it("heartbeat answers the nudges, each with a signal and a message key", () => {
    const ok = (data: unknown) => HeartbeatResponseSchema.safeParse({ ok: true, data });
    expect(ok({ nudges: [] }).success).toBe(true);
    expect(ok({ nudges: [{ signal: "yawn", messageKey: "monitor.nudge.yawn" }] }).success).toBe(true);
    expect(ok({ nudges: [{ signal: "nope", messageKey: "k" }] }).success).toBe(false);
  });

  it("a reason answers the ticket, its state and how it was scored", () => {
    const ok = (data: unknown) => GiveReasonResponseSchema.safeParse({ ok: true, data });
    expect(ok({ ticketId: "t1", state: "answered", scoredAs: "honest" }).success).toBe(true);
    expect(
      ok({ ticketId: "t1", state: "answered", scoredAs: "silence", messageKey: "monitor.reason.over_quota" })
        .success,
    ).toBe(true);
    expect(ok({ ticketId: "t1", state: "answered", scoredAs: "other" }).success).toBe(false);
  });
});
