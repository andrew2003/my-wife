import { describe, expect, it } from "vitest";
import {
  CancelRoutineLevelChangeResponseSchema,
  ChangeRoutineLevelRequestSchema,
  ChangeRoutineLevelResponseSchema,
  CreateRoutineRequestSchema,
  CreateRoutineResponseSchema,
  DeleteRoutineResponseSchema,
  ListRoutinesResponseSchema,
  RecordRoutineCheckinRequestSchema,
  RecordRoutineCheckinResponseSchema,
  UpdateRoutineRequestSchema,
  WakeTodayResponseSchema,
} from "../src";

const days = [
  "2026-11-23",
  "2026-11-24",
  "2026-11-25",
  "2026-11-26",
  "2026-11-27",
  "2026-11-28",
  "2026-11-29",
].map((date, i) => ({ date, mark: (["kept", "late", "none"] as const)[i % 3] }));

const routine = {
  id: "wake",
  kind: "wake",
  name: null,
  time: "06:30",
  leadMinutes: 0,
  level: "commit",
  commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 1 },
  pendingChange: { to: "track", effectiveFrom: "2026-11-29T17:00:00.000Z" },
  inForce: { time: "06:30", dueTime: "06:30", method: "photo_challenge", graceMinutes: 15, faultWeight: 2 },
  heldChanges: [{ field: "faultWeight", effectiveFrom: "2026-11-29T17:00:00.000Z" }],
  week: days,
  streak: 5,
};

describe("ListRoutinesResponseSchema", () => {
  it("accepts a starter routine and a custom routine", () => {
    const custom = {
      ...routine,
      id: "r_1",
      kind: "custom",
      name: "Exercise",
      level: "off",
      pendingChange: null,
    };
    const body = { ok: true, data: { today: "2026-11-27", routines: [routine, custom] } };
    expect(ListRoutinesResponseSchema.safeParse(body).success).toBe(true);
  });
  it.each([
    ["method", { ...routine, commit: { ...routine.commit, method: "email" } }],
    ["mark", { ...routine, week: [{ date: "2026-11-23", mark: "missed" }] }],
    ["level", { ...routine, level: "strict" }],
    ["negative grace", { ...routine, commit: { ...routine.commit, graceMinutes: -1 } }],
    ["time", { ...routine, time: "6:30" }],
    ["missing values in force", { ...routine, inForce: undefined }],
    ["missing due time in force", { ...routine, inForce: { ...routine.inForce, dueTime: undefined } }],
    ["due time in force", { ...routine, inForce: { ...routine.inForce, dueTime: "13:3" } }],
    ["missing held changes", { ...routine, heldChanges: undefined }],
    ["time in force", { ...routine, inForce: { ...routine.inForce, time: "6:30" } }],
    ["held field", { ...routine, heldChanges: [{ ...routine.heldChanges[0], field: "name" }] }],
    ["held date", { ...routine, heldChanges: [{ field: "time", effectiveFrom: "2026-11-30" }] }],
  ])("rejects a bad %s", (_n, bad) => {
    const body = { ok: true, data: { today: "2026-11-27", routines: [bad] } };
    expect(ListRoutinesResponseSchema.safeParse(body).success).toBe(false);
  });
  it("accepts the common error shape", () => {
    expect(
      ListRoutinesResponseSchema.safeParse({
        ok: false,
        error: { code: "schedule.unauthenticated" },
      }).success,
    ).toBe(true);
  });
});

describe("level changes", () => {
  it("accepts the request and response", () => {
    expect(
      ChangeRoutineLevelRequestSchema.safeParse({ routineId: "wake", from: "commit", to: "track" })
        .success,
    ).toBe(true);
    const change = {
      routineId: "wake",
      from: "commit",
      to: "track",
      effectiveFrom: "2026-11-29T17:00:00.000Z",
    };
    expect(ChangeRoutineLevelResponseSchema.safeParse({ ok: true, data: { change } }).success).toBe(
      true,
    );
  });
  it("rejects an unknown level", () => {
    expect(
      ChangeRoutineLevelRequestSchema.safeParse({ routineId: "wake", from: "commit", to: "x" })
        .success,
    ).toBe(false);
  });
  it("accepts the cancel response and its error", () => {
    expect(
      CancelRoutineLevelChangeResponseSchema.safeParse({ ok: true, data: { cancelled: true } })
        .success,
    ).toBe(true);
    expect(
      CancelRoutineLevelChangeResponseSchema.safeParse({
        ok: false,
        error: { code: "schedule.no_pending_change" },
      }).success,
    ).toBe(true);
  });
});

describe("check-ins", () => {
  it("accepts a request and a response", () => {
    expect(RecordRoutineCheckinRequestSchema.safeParse({ routineId: "lunch" }).success).toBe(true);
    expect(RecordRoutineCheckinRequestSchema.safeParse({}).success).toBe(false);
    expect(
      RecordRoutineCheckinResponseSchema.safeParse({ ok: true, data: { recorded: true } }).success,
    ).toBe(true);
  });
});

describe("routine writes", () => {
  it("creates at remind, track or commit only", () => {
    const ok = { name: "Exercise", time: "17:30", level: "remind" };
    expect(CreateRoutineRequestSchema.safeParse(ok).success).toBe(true);
    expect(CreateRoutineRequestSchema.safeParse({ ...ok, level: "off" }).success).toBe(false);
    expect(CreateRoutineRequestSchema.safeParse({ ...ok, name: "" }).success).toBe(false);
    expect(CreateRoutineResponseSchema.safeParse({ ok: true, data: { routine } }).success).toBe(
      true,
    );
  });
  it("updates any subset of fields", () => {
    expect(UpdateRoutineRequestSchema.safeParse({}).success).toBe(true);
    expect(
      UpdateRoutineRequestSchema.safeParse({
        name: "Run",
        time: "07:00",
        leadMinutes: 30,
        commit: { method: "button", graceMinutes: 10, faultWeight: 2 },
      }).success,
    ).toBe(true);
    expect(UpdateRoutineRequestSchema.safeParse({ commit: { method: "nope" } }).success).toBe(
      false,
    );
  });
  it("deletes at once or leaves a pending change", () => {
    expect(
      DeleteRoutineResponseSchema.safeParse({
        ok: true,
        data: { deleted: true, pendingChange: null },
      }).success,
    ).toBe(true);
    expect(
      DeleteRoutineResponseSchema.safeParse({
        ok: true,
        data: {
          deleted: false,
          pendingChange: { to: "off", effectiveFrom: "2026-11-29T17:00:00.000Z" },
        },
      }).success,
    ).toBe(true);
  });
});

describe("WakeTodayResponseSchema", () => {
  const wake = {
    challengeId: "c1",
    state: "graded",
    grade: "pass",
    wakeAt: "2026-11-27T23:30:00.000Z",
    wakeTime: "2026-11-27T23:31:00.000Z",
    minutesLate: 1,
    onTime: true,
    messageKey: "wake.challenge.fingers",
    params: { count: 3 },
    expiresAt: "2026-11-27T23:45:00.000Z",
  };
  it("accepts a graded wake, a waiting wake and none", () => {
    expect(WakeTodayResponseSchema.safeParse({ ok: true, data: { wake } }).success).toBe(true);
    const waiting = {
      ...wake,
      state: "sent",
      grade: null,
      wakeTime: null,
      minutesLate: null,
      onTime: null,
    };
    expect(WakeTodayResponseSchema.safeParse({ ok: true, data: { wake: waiting } }).success).toBe(
      true,
    );
    expect(WakeTodayResponseSchema.safeParse({ ok: true, data: { wake: null } }).success).toBe(
      true,
    );
  });
  it("rejects a wake without the challenge prompt", () => {
    const { messageKey: _m, ...bad } = wake;
    expect(WakeTodayResponseSchema.safeParse({ ok: true, data: { wake: bad } }).success).toBe(
      false,
    );
  });
});
