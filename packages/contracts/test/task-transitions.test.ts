import { describe, expect, it } from "vitest";
import { CompleteTaskResponseSchema, StartTaskResponseSchema } from "../src";

const task = {
  id: "t1",
  title: "Write report",
  day: "2026-11-23",
  window: null,
  estimatedMinutes: 60,
  energyLevel: null,
  definitionOfDone: null,
  monitoringProfile: "none",
  kind: "desk",
  state: "in_progress",
  carriedCount: 0,
  parentRecurrenceId: null,
};

describe.each([
  ["StartTaskResponseSchema", StartTaskResponseSchema],
  ["CompleteTaskResponseSchema", CompleteTaskResponseSchema],
])("%s", (_name, schema) => {
  it("accepts the changed task", () => {
    expect(schema.safeParse({ ok: true, data: { task } }).success).toBe(true);
  });

  it("accepts the common error shape", () => {
    const body = { ok: false, error: { code: "schedule.task_not_in_plan" } };
    expect(schema.safeParse(body).success).toBe(true);
  });

  it("rejects a success without a task", () => {
    expect(schema.safeParse({ ok: true, data: {} }).success).toBe(false);
  });

  it("rejects a task with an unknown state", () => {
    const body = { ok: true, data: { task: { ...task, state: "x" } } };
    expect(schema.safeParse(body).success).toBe(false);
  });
});
