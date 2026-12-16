import { describe, expect, it } from "vitest";
import {
  FINISH_EARLY_ERROR_CODES,
  FinishEarlyResponseSchema,
  LEAVE_ERROR_CODES,
  LeaveLimitDetailsSchema,
  LeaveRequestSchema,
  LeaveResponseSchema,
} from "../src";

const task = {
  id: "t1",
  title: "Study",
  day: "2026-12-16",
  window: { start: "09:00", end: "10:00" },
  estimatedMinutes: 60,
  energyLevel: null,
  definitionOfDone: null,
  monitoringProfile: "camera",
  kind: "desk",
  state: "done",
  carriedCount: 0,
  parentRecurrenceId: null,
};
const session = {
  id: "s1",
  taskId: "t1",
  startedAt: "2026-12-16T02:00:00.000Z",
  durationMinutes: 25,
  endedAt: "2026-12-16T02:10:00.000Z",
  plannedEndAt: "2026-12-16T02:25:00.000Z",
  remainingSeconds: 0,
  phase: "done",
  monitoringPaused: false,
  break: null,
  serverNow: "2026-12-16T02:10:00.000Z",
};
const leave = {
  id: "l1",
  taskId: "t1",
  day: "2026-12-16",
  reason: "Doctor",
  monitored: true,
  requestedAt: "2026-12-16T01:00:00.000Z",
};

describe("finish-early and leave schemas", () => {
  it.each([
    ["with a session", { ok: true, data: { task, session } }, true],
    ["without a session", { ok: true, data: { task, session: null } }, true],
    ["missing session key", { ok: true, data: { task } }, false],
    ["error", { ok: false, error: { code: "schedule.finish_early_invalid_state" } }, true],
  ])("finish-early response: %s", (_n, v, ok) => {
    expect(FinishEarlyResponseSchema.safeParse(v).success).toBe(ok);
  });

  it.each([
    [{ reason: "Doctor" }, true],
    [{ reason: "" }, false],
    [{ reason: "   " }, false],
    [{}, false],
  ])("leave request %j", (v, ok) => {
    expect(LeaveRequestSchema.safeParse(v).success).toBe(ok);
  });

  it("leave response", () => {
    expect(LeaveResponseSchema.safeParse({ ok: true, data: { leave, task } }).success).toBe(true);
    expect(LeaveResponseSchema.safeParse({ ok: true, data: { task } }).success).toBe(false);
  });

  it("lists the refusal codes", () => {
    expect([...FINISH_EARLY_ERROR_CODES, ...LEAVE_ERROR_CODES]).toEqual([
      "schedule.finish_early_invalid_state",
      "schedule.finish_early_subtasks_open",
      "schedule.leave_already_started",
      "schedule.leave_limit_reached",
    ]);
    expect(LeaveLimitDetailsSchema.safeParse({ limit: 2 }).success).toBe(true);
  });
});
