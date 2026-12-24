import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { resolveCommitSettings } from "../src/routine-commit";
import { overlayRoutineSettings, type RoutineDef } from "../src/routine-defs";
import { createMemoryRoutineStore } from "../src/routines";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const H = { "x-user-id": "u1" };

// The user's zone defaults to UTC+7 and the week starts on Monday; 2026-11-23 is a Monday.
/** UTC ISO of a local `HH:MM` on a day of November 2026. */
const local = (day: number, time: string) =>
  new Date(`2026-11-${String(day).padStart(2, "0")}T${time}:00+07:00`).toISOString();

interface Fault {
  routine: string;
  weight: number;
  occurredAt: string;
}

async function setup(level = "commit") {
  const events: EventEnvelope[] = [];
  const wakeSent: string[] = [];
  let clock = local(23, "05:00");
  const commit = (method: string) => ({ method, grace_minutes: 15, fault_weight: 2 });
  const app = await createApp(config, {
    publish: (e: EventEnvelope) => void events.push(e),
    readSettings: async () => ({
      "routine.lunch.level": level,
      "routine.sleep.level": level,
      "routine.wake.level": level,
      "routine.wake.time": "07:00",
      "routine.sleep.start": "23:00",
      "routine.meal.lunch_window": { from: "11:30", to: "13:30", durationMinutes: 30 },
      "routine.commit.lunch": commit("button"),
      "routine.commit.sleep": commit("web_activity"),
      "routine.commit.wake": commit("photo_challenge"),
    }),
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    checkinsHeldSince: new Date(0),
    sendPhotoRequest: async () => void wakeSent.push(`photo ${clock}`),
    sendWakeMessage: async (_u, m) =>
      void wakeSent.push(`${m.button ? "button" : "text"} ${clock}`),
  });
  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
    app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
  await call("POST", "/weeks", { firstDay: "2026-11-23" });
  await call("GET", "/routines");
  const faults = (routine: string) =>
    events
      .filter((e) => e.type === "routine.late_detected")
      .map((e) => e.payload as Fault)
      .filter((p) => p.routine === routine);
  return {
    faults,
    wakeSent,
    checkin: (routineId: string) => call("POST", "/routines/checkins", { routineId }),
    mark: async (id: string, date: string) => {
      const res = await call("GET", "/routines");
      const routines = res.json().data.routines as Array<{
        id: string;
        week: Array<{ date: string; mark: string }>;
      }>;
      return routines.find((r) => r.id === id)!.week.find((d) => d.date === date)!.mark;
    },
    at: (day: number, time: string) => void (clock = local(day, time)),
    put: async (id: string, payload: object) => {
      const res = await call("PUT", `/routines/${id}`, payload);
      expect(res.statusCode).toBe(200);
      return res.json().data.routine;
    },
    /** Runs the routine and wake jobs at a local time. */
    tick: async (day: number, time: string) => {
      clock = local(day, time);
      await call("POST", "/jobs/routines");
      await call("POST", "/jobs/wake");
    },
    /** A lunch day with no check-in: seen open, then past every deadline used here. */
    async lunchDay(day: number) {
      await this.tick(day, "12:00");
      await this.tick(day, "17:00");
    },
    /** Unbroken web activity from before bedtime until `until`. */
    async browse(day: number, from: string, until: string) {
      for (
        let ms = Date.parse(local(day, from));
        ms <= Date.parse(local(day, until));
        ms += 240_000
      ) {
        clock = new Date(ms).toISOString();
        await call("POST", "/sleep/activity", { at: clock });
      }
    },
  };
}

describe("a looser commit setting waits for the next week (#1733)", () => {
  // [name, edit, weight this week, weight next week]
  it.each([
    ["a lower fault weight", { faultWeight: 1 }, 2, 1],
    ["a higher fault weight", { faultWeight: 5 }, 5, 5],
  ])("%s", async (_name, commit, now, next) => {
    const t = await setup();
    await t.put("lunch", { commit });
    await t.lunchDay(23);
    await t.lunchDay(30);
    expect(t.faults("meal").map((f) => f.weight)).toEqual([now, next]);
  });

  // [name, grace, deadline this week, deadline next week]
  it.each([
    ["a longer grace period", 90, "13:45", "15:00"],
    ["a shorter grace period", 5, "13:35", "13:35"],
  ])("%s", async (_name, graceMinutes, now, next) => {
    const t = await setup();
    await t.put("lunch", { commit: { graceMinutes } });
    await t.lunchDay(23);
    await t.lunchDay(29); // Sunday, the last day of the week
    await t.lunchDay(30);
    expect(t.faults("meal").map((f) => f.occurredAt)).toEqual([
      local(23, now),
      local(29, now),
      local(30, next),
    ]);
  });

  it("keeps an earlier tightening when loosened again in the same week", async () => {
    const t = await setup();
    await t.put("lunch", { commit: { graceMinutes: 5, faultWeight: 4 } });
    await t.put("lunch", { commit: { graceMinutes: 90, faultWeight: 1 } });
    await t.lunchDay(23);
    expect(t.faults("meal")).toMatchObject([{ occurredAt: local(23, "13:35"), weight: 4 }]);
  });

  it("keeps this week's grace in the week strip too", async () => {
    const t = await setup();
    await t.put("lunch", { commit: { graceMinutes: 90 } });
    t.at(23, "14:00"); // late with grace 15, in time with 90
    await t.checkin("lunch");
    expect(await t.mark("lunch", "2026-11-23")).toBe("late");
  });

  it("applies at once when the routine is not committed", async () => {
    const t = await setup("track");
    await t.put("lunch", { time: "15:00", commit: { graceMinutes: 90, faultWeight: 1 } });
    await t.put("lunch", { time: "11:00" });
    await t.lunchDay(23);
    expect(t.faults("meal")).toHaveLength(0);
  });
});

describe("a moved time of a committed routine (#1733)", () => {
  // [name, edit time, new window start, deadline on the 23rd, on the 24th, on the 30th]
  it.each([
    ["moved later", "05:00", "14:00", "13:45", "13:45", "16:15"],
    ["moved earlier, before the new window", "05:00", "09:00", "11:15", "11:15", "11:15"],
    ["moved earlier into the past", "12:00", "09:00", "13:45", "11:15", "11:15"],
    ["moved earlier, new window already open", "10:00", "09:00", "13:45", "11:15", "11:15"],
  ])("a meal window %s", async (_name, editAt, time, first, second, third) => {
    const t = await setup();
    if (editAt >= "11:30") await t.tick(23, "11:31");
    t.at(23, editAt);
    const card = await t.put("lunch", { time });
    expect(card.time).toBe(time);
    for (const day of [23, 24, 30]) {
      await t.tick(day, "09:30");
      await t.lunchDay(day);
      await t.tick(day, "14:30");
      await t.tick(day, "17:00");
    }
    expect(t.faults("meal").map((f) => f.occurredAt)).toEqual([
      local(23, first),
      local(24, second),
      local(30, third),
    ]);
  });

  // [name, edit time, new wake time, photo asked on the 23rd, on the 24th]
  it.each([
    ["moved later", "05:00", "09:00", "07:00", "07:00"],
    ["moved earlier", "05:00", "06:00", "06:00", "06:00"],
    ["moved earlier into the past", "06:50", "06:00", "07:00", "06:00"],
  ])("a wake time %s", async (_name, editAt, time, first, second) => {
    const t = await setup();
    t.at(23, editAt);
    await t.put("wake", { time });
    for (const day of [23, 24]) {
      for (const at of ["06:00", "06:51", "07:00", "09:00"]) {
        if (day === 23 && at < editAt) continue;
        await t.tick(day, at);
      }
    }
    expect(t.wakeSent).toEqual([`photo ${local(23, first)}`, `photo ${local(24, second)}`]);
  });

  // [name, new bedtime, fault this week]
  it.each([
    ["moved later", "23:45", 1],
    ["moved past midnight", "00:30", 1],
  ])("a bedtime %s keeps this week's bedtime", async (_name, time, count) => {
    const t = await setup();
    await t.put("sleep", { time });
    await t.browse(23, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(count);
  });

  it("a later bedtime applies from the next week", async () => {
    const t = await setup();
    await t.put("sleep", { time: "23:45" });
    await t.browse(30, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(0);
  });
});

describe("switching a committed routine to a method that proves less (#1733)", () => {
  // [name, edit, faults this week, faults next week]
  it.each([
    ["bedtime to the button", { method: "button" }, 1, 0],
    ["bedtime to a photo", { method: "photo_challenge" }, 1, 0],
    ["a longer bedtime grace", { graceMinutes: 60 }, 1, 0],
  ])("%s", async (_name, commit, now, next) => {
    const t = await setup();
    await t.put("sleep", { commit });
    await t.browse(23, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(now);
    await t.browse(30, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(now + next);
  });

  it("wake-up from the photo to the button keeps the photo this week", async () => {
    const t = await setup();
    await t.put("wake", { commit: { method: "button" } });
    await t.tick(29, "07:00");
    await t.tick(30, "07:00");
    expect(t.wakeSent).toEqual([`photo ${local(29, "07:00")}`, `button ${local(30, "07:00")}`]);
  });

  it("wake-up from the button to the photo applies at once", async () => {
    const t = await setup("track");
    await t.put("wake", { commit: { method: "button" } });
    await t.put("wake", { commit: { method: "photo_challenge" } });
    await t.tick(23, "07:00");
    expect(t.wakeSent).toEqual([`button ${local(23, "07:00")}`]);
  });
});

// Rows stored before #1733 hold only `buttonUntil` (#1722).
describe("a stored meal method switch", () => {
  it.each([
    ["before it lapses", local(29, "11:30"), "button"],
    ["after it lapses", local(30, "11:30"), "photo_challenge"],
  ])("%s", (_name, day, method) => {
    const def: RoutineDef = {
      userId: "u1",
      id: "lunch",
      kind: "meal",
      name: null,
      time: "11:30",
      leadMinutes: 0,
      level: "commit",
      commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 2 },
      buttonUntil: local(30, "00:00"),
    };
    // The settings view is read at or after the judged instant.
    const raw = overlayRoutineSettings({}, [def], new Date(day));
    expect(resolveCommitSettings(raw, "lunch", Date.parse(day)).method).toBe(method);
  });
});
