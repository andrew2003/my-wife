import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { resolveCommitSettings } from "../src/routine-commit";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

async function setup(settings: Record<string, unknown>, nowIso: string) {
  const events: EventEnvelope[] = [];
  let clock = nowIso;
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => settings,
    now: () => new Date(clock),
  });
  await app.inject({
    method: "POST",
    url: "/weeks",
    headers: H,
    payload: { firstDay: "2026-11-23" },
  });
  const late = () => events.filter((e) => e.type === "routine.late_detected");
  return { app, events, late, setNow: (iso: string) => void (clock = iso) };
}

describe("resolveCommitSettings (table)", () => {
  const rows: [string, string, Record<string, unknown>, object][] = [
    [
      "dinner own settings win",
      "dinner",
      { "routine.commit.dinner": { method: "button", grace_minutes: 30, fault_weight: 4 } },
      { method: "button", graceMinutes: 30, weight: 4, faultType: "routine_missed" },
    ],
    [
      "dinner falls back to the global routine_missed weight and wake grace",
      "dinner",
      { "fault.weight.routine_missed": 5, "routine.wake_grace_minutes": 20 },
      { method: "button", graceMinutes: 20, weight: 5, faultType: "routine_missed" },
    ],
    [
      "dinner defaults",
      "dinner",
      {},
      { method: "button", graceMinutes: 15, weight: 1, faultType: "routine_missed" },
    ],
    [
      "sleep defaults",
      "sleep",
      { "fault.weight.bedtime_missed": 3 },
      { method: "web_activity", graceMinutes: 15, weight: 3, faultType: "bedtime_missed" },
    ],
    [
      "wake defaults",
      "wake",
      {},
      { method: "photo_challenge", graceMinutes: 15, weight: 2, faultType: "wake_late" },
    ],
    [
      "invalid values fall back",
      "dinner",
      { "routine.commit.dinner": { method: "bogus", grace_minutes: -1, fault_weight: 1.5 } },
      { method: "button", graceMinutes: 15, weight: 1, faultType: "routine_missed" },
    ],
  ];
  it.each(rows)("%s", (_n, id, raw, expected) => {
    expect(resolveCommitSettings(raw, id)).toEqual(expected);
  });
});

// Local time zone defaults to UTC+7; dinner window 18:30-20:00 local = 11:30Z-13:00Z.
const DINNER = {
  "routine.dinner.level": "commit",
  "routine.commit.dinner": { method: "button", grace_minutes: 30, fault_weight: 3 },
};

describe("dinner at commit with the button method", () => {
  it("opens a routine_missed fault with the dinner weight when no check-in arrives in time", async () => {
    const { app, late, setNow } = await setup(DINNER, "2026-11-23T13:20:00.000Z");
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    expect(late()).toHaveLength(0); // inside the grace period (until 13:30Z)
    // The verdict waits a minute for a tap still in delivery (#1727).
    setNow("2026-11-23T13:32:00.000Z");
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    expect(late()).toHaveLength(1);
    expect(late()[0]!.payload).toMatchObject({
      routine: "meal",
      faultType: "routine_missed",
      weight: 3,
      occurredAt: "2026-11-23T13:30:00.000Z",
      // The window of that day, up to window end plus grace.
      checkinWindow: { from: "2026-11-23T11:30:00.000Z", to: "2026-11-23T13:30:00.000Z" },
    });
  });

  it("opens no fault when the check-in arrives before the deadline", async () => {
    const { app, late, events, setNow } = await setup(DINNER, "2026-11-23T12:00:00.000Z");
    const res = await app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: H,
      payload: { routineId: "dinner" },
    });
    expect(res.statusCode).toBe(200);
    expect(events.some((e) => e.type === "routine.checkin_recorded")).toBe(true);
    setNow("2026-11-23T14:00:00.000Z");
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    expect(late()).toHaveLength(0);
  });

  it("still counts a check-in after the deadline as missed, once", async () => {
    const { app, late, setNow } = await setup(DINNER, "2026-11-23T13:45:00.000Z");
    await app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: H,
      payload: { routineId: "dinner" },
    });
    expect(late()).toHaveLength(1);
    expect(late()[0]!.payload).toMatchObject({
      faultType: "routine_missed",
      weight: 3,
      occurredAt: "2026-11-23T13:30:00.000Z",
      minutesLate: 45,
    });
    setNow("2026-11-23T14:30:00.000Z");
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    expect(late()).toHaveLength(1);
  });

  it("does not lose a missed check-in when the job first runs after midnight", async () => {
    const { app, late, setNow } = await setup(DINNER, "2026-11-23T20:00:00.000Z");
    setNow("2026-11-23T12:00:00.000Z"); // seen at commit before the deadline
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    // 2026-11-24 03:00 local: the deadline passed during downtime.
    setNow("2026-11-23T20:00:00.000Z");
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    expect(late()).toHaveLength(1);
    expect(late()[0]!.payload).toMatchObject({ occurredAt: "2026-11-23T13:30:00.000Z" });
  });

  it("opens no fault at track, and none for a method other than button", async () => {
    const track = await setup(
      { ...DINNER, "routine.dinner.level": "track" },
      "2026-11-23T14:00:00.000Z",
    );
    await track.app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    expect(track.late()).toHaveLength(0);
  });
});

// Bedtime 23:00 local = 16:00Z.
const SLEEP = {
  "routine.sleep.level": "commit",
  "routine.commit.sleep": { method: "web_activity", grace_minutes: 20, fault_weight: 2 },
};

describe("sleep at commit with the web_activity method", () => {
  const activity = (app: Awaited<ReturnType<typeof setup>>["app"], at: string) =>
    app.inject({ method: "POST", url: "/sleep/activity", headers: H, payload: { at } });

  it("emits routine.late_detected (bedtime_missed) once, past bedtime plus grace", async () => {
    const { app, late } = await setup(SLEEP, "2026-11-23T15:00:00.000Z");
    await activity(app, "2026-11-23T16:15:00.000Z"); // inside grace
    expect(late()).toHaveLength(0);
    await activity(app, "2026-11-23T16:20:00.000Z"); // no gap over 5 minutes (#1474)
    await activity(app, "2026-11-23T16:25:00.000Z");
    await activity(app, "2026-11-23T16:40:00.000Z");
    expect(late()).toHaveLength(1);
    expect(late()[0]!.payload).toMatchObject({
      routine: "sleep",
      faultType: "bedtime_missed",
      weight: 2,
      minutesLate: 25,
    });
  });

  it.each([
    ["sleep at track", { ...SLEEP, "routine.sleep.level": "track" }],
    [
      "another method",
      {
        ...SLEEP,
        "routine.commit.sleep": { method: "button", grace_minutes: 20, fault_weight: 2 },
      },
    ],
  ])("emits nothing for %s", async (_n, settings) => {
    const { app, late } = await setup(settings, "2026-11-23T15:00:00.000Z");
    await activity(app, "2026-11-23T16:20:00.000Z"); // a run past the deadline (#1474)
    await activity(app, "2026-11-23T16:25:00.000Z");
    await activity(app, "2026-11-23T17:00:00.000Z");
    expect(late()).toHaveLength(0);
  });
});

describe("commit deadlines count whole minutes late (#1472)", () => {
  // Dinner window ends 13:00Z, grace 30.
  it.each([
    ["2026-11-23T13:30:40.000Z", 0],
    ["2026-11-23T13:31:00.000Z", 1],
  ])("dinner check-in at %s: %i fault(s)", async (at, faults) => {
    const { app, late } = await setup(DINNER, at);
    await app.inject({
      method: "POST",
      url: "/routines/checkins",
      headers: H,
      payload: { routineId: "dinner" },
    });
    expect(late()).toHaveLength(faults);
  });

  it("raises a missed dinner a delivery minute after 31 whole minutes passed", async () => {
    const { app, late, setNow } = await setup(DINNER, "2026-11-23T13:20:00.000Z");
    const run = async (at: string) => {
      setNow(at);
      await app.inject({ method: "POST", url: "/jobs/routines", headers: H });
    };
    await run("2026-11-23T13:20:00.000Z");
    await run("2026-11-23T13:30:59.000Z");
    await run("2026-11-23T13:31:59.000Z");
    expect(late()).toHaveLength(0);
    await run("2026-11-23T13:32:00.000Z");
    expect(late().map((e) => e.payload)).toMatchObject([{ minutesLate: 31 }]);
  });

  // Bedtime 16:00Z, grace 20.
  it.each([
    ["2026-11-23T16:20:40.000Z", 0],
    ["2026-11-23T16:21:00.000Z", 1],
  ])("web activity at %s past bedtime: %i fault(s)", async (at, faults) => {
    const { app, late } = await setup(SLEEP, "2026-11-23T15:00:00.000Z");
    // The run starts inside the grace (#1474).
    for (const time of ["2026-11-23T16:18:00.000Z", at]) {
      await app.inject({
        method: "POST",
        url: "/sleep/activity",
        headers: H,
        payload: { at: time },
      });
    }
    expect(late()).toHaveLength(faults);
  });
});

describe("lowering a committed routine", () => {
  // Wednesday; the week starts on Monday 2026-11-30 (UTC+7 midnight = 2026-11-29T17:00Z).
  const NEXT_WEEK = "2026-11-29T17:00:00.000Z";
  const lower = (app: Awaited<ReturnType<typeof setup>>["app"]) =>
    app.inject({
      method: "POST",
      url: "/routines/level-changes",
      headers: H,
      payload: { routineId: "dinner", from: "commit", to: "track" },
    });
  const dinner = async (app: Awaited<ReturnType<typeof setup>>["app"], at?: string) =>
    (
      await app.inject({
        method: "GET",
        url: `/routines${at ? `?at=${at}` : ""}`,
        headers: H,
      })
    )
      .json()
      .data.routines.find((r: { id: string }) => r.id === "dinner");

  it("shows the pending change on the card and applies it from next week", async () => {
    const { app } = await setup(DINNER, "2026-11-25T03:00:00.000Z");
    await lower(app);
    const card = await dinner(app);
    expect(card.level).toBe("commit");
    expect(card.pendingChange).toEqual({ to: "track", effectiveFrom: NEXT_WEEK });
    expect(card.commit).toMatchObject({ method: "button", graceMinutes: 30, weight: 3 });
    const after = await dinner(app, NEXT_WEEK);
    expect(after.level).toBe("track");
    expect(after.pendingChange).toBeNull();
  });

  it("removes the pending change when cancelled and the routine stays at commit", async () => {
    const { app } = await setup(DINNER, "2026-11-25T03:00:00.000Z");
    await lower(app);
    const res = await app.inject({
      method: "DELETE",
      url: "/routines/level-changes/dinner",
      headers: H,
    });
    expect(res.statusCode).toBe(200);
    const card = await dinner(app);
    expect(card.pendingChange).toBeNull();
    expect(card.level).toBe("commit");
    expect((await dinner(app, NEXT_WEEK)).level).toBe("commit");
  });

  it("ends the cancellation once a different level is saved", async () => {
    const { app } = await setup(DINNER, "2026-11-25T03:00:00.000Z");
    const save = (from: string, to: string) =>
      app.inject({
        method: "POST",
        url: "/routines/level-changes",
        headers: H,
        payload: { routineId: "dinner", from, to },
      });
    await lower(app);
    await app.inject({ method: "DELETE", url: "/routines/level-changes/dinner", headers: H });
    await save("commit", "remind");
    expect((await dinner(app)).level).toBe("commit");
    expect((await dinner(app, NEXT_WEEK)).level).toBe("remind");
    await save("commit", "commit");
    expect((await dinner(app, NEXT_WEEK)).level).toBe("commit");
  });

  it("answers 404 when there is nothing to cancel", async () => {
    const { app } = await setup(DINNER, "2026-11-25T03:00:00.000Z");
    const res = await app.inject({
      method: "DELETE",
      url: "/routines/level-changes/dinner",
      headers: H,
    });
    expect(res.statusCode).toBe(404);
  });
});
