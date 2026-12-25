import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { RoutineViewSchema } from "@my-wife/contracts";
import type { EventEnvelope, RoutineView } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { resolveCommitSettings } from "../src/routine-commit";
import {
  createMemoryRoutineDefStore,
  effectiveDef,
  holdLoosening,
  overlayRoutineSettings,
  type RoutineDef,
} from "../src/routine-defs";
import { NIGHT_SPAN_MS } from "../src/sleep";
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

async function setup(level = "commit", extra: Record<string, unknown> = {}) {
  const events: EventEnvelope[] = [];
  const wakeSent: string[] = [];
  let clock = local(23, "05:00");
  const commit = (method: string) => ({ method, grace_minutes: 15, fault_weight: 2 });
  const routineDefStore = createMemoryRoutineDefStore();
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
      ...extra,
    }),
    now: () => new Date(clock),
    routineStore: createMemoryRoutineStore(),
    routineDefStore,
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
    events,
    wakeSent,
    atInstant: (iso: string) => void (clock = iso),
    sleepTick: async (iso: string) => {
      clock = iso;
      await call("POST", "/jobs/sleep");
    },
    bedtimeOf: async (date: string) =>
      (await call("GET", `/sleep/night?date=${date}`)).json().data?.night.bedtimeAt as string,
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
    card: async (id: string, at?: string) => {
      const res = await call("GET", at ? `/routines?at=${encodeURIComponent(at)}` : "/routines");
      return (res.json().data.routines as RoutineView[]).find((r) => r.id === id)!;
    },
    /** Writes a record as an earlier version of the service stored it. */
    storedDef: async (id: string, patch: Partial<RoutineDef>) => {
      await call("GET", "/routines");
      routineDefStore.put({ ...routineDefStore.get("u1", id)!, ...patch });
    },
    create: async (payload: object) => {
      const res = await call("POST", "/routines", payload);
      expect(res.statusCode).toBe(200);
      return res.json().data.routine as RoutineView;
    },
    put: async (id: string, payload: object) => {
      const res = await call("PUT", `/routines/${id}`, payload);
      expect(res.statusCode).toBe(200);
      return res.json().data.routine;
    },
    // A bedtime method switched before the service refused that (MW-749).
    storedSleepMethod: async (method: "button" | "photo_challenge") => {
      await call("GET", "/routines");
      const def = routineDefStore.get("u1", "sleep")!;
      const next = { ...def, commit: { ...def.commit, method } };
      const weekEnd = new Date(local(30, "00:00"));
      routineDefStore.put(holdLoosening(def, next, new Date(clock), weekEnd, {}));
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
  // [name, stored method, faults this week, faults next week]
  it.each([
    ["bedtime stored as the button", "button", 1, 0],
    ["bedtime stored as a photo", "photo_challenge", 1, 0],
  ] as const)("%s", async (_name, method, now, next) => {
    const t = await setup();
    await t.storedSleepMethod(method);
    await t.browse(23, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(now);
    await t.browse(30, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(now + next);
  });

  it("a longer bedtime grace", async () => {
    const t = await setup();
    await t.put("sleep", { commit: { graceMinutes: 60 } });
    await t.browse(23, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(1);
    await t.browse(30, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(1);
  });

  it("choosing web activity over a stored button applies at once", async () => {
    const t = await setup("commit", {
      "routine.commit.sleep": { method: "button", grace_minutes: 15, fault_weight: 2 },
    });
    await t.put("sleep", { commit: { method: "web_activity" } });
    await t.browse(23, "22:56", "23:24");
    expect(t.faults("sleep")).toHaveLength(1);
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

// A bedtime edit applies from the next night (decision "Routine change timing"): tonight's stays.
describe("an edited bedtime of a committed routine keeps tonight's (#1733)", () => {
  const SAIGON = { zone: "Asia/Ho_Chi_Minh", offset: "+07:00" };
  const NEW_YORK = { zone: "America/New_York", offset: "-05:00" };

  interface Row {
    name: string;
    zone: typeof SAIGON;
    lead: number;
    old: string;
    /** `[day, local time]` of the edit. */
    edit: [number, string];
    next: string;
    /** Day of the night that keeps the old bedtime, and of a later one that has the new. */
    kept: number;
    moved: number;
  }
  // prettier-ignore
  const rows: Row[] = [
    { name: "after midnight, edited the evening before", zone: SAIGON, lead: 30, old: "00:30", edit: [23, "23:10"], next: "22:00", kept: 24, moved: 25 },
    { name: "after midnight, another zone", zone: NEW_YORK, lead: 30, old: "00:30", edit: [23, "23:10"], next: "22:00", kept: 24, moved: 25 },
    { name: "after midnight, no lead, edited just before it", zone: SAIGON, lead: 0, old: "00:30", edit: [24, "00:10"], next: "23:00", kept: 24, moved: 25 },
    { name: "already past when edited", zone: SAIGON, lead: 30, old: "23:00", edit: [23, "23:45"], next: "22:00", kept: 23, moved: 24 },
    { name: "still ahead when edited", zone: SAIGON, lead: 30, old: "23:00", edit: [23, "13:00"], next: "22:00", kept: 23, moved: 24 },
    { name: "still ahead, another zone", zone: NEW_YORK, lead: 30, old: "23:00", edit: [23, "13:00"], next: "22:00", kept: 23, moved: 24 },
  ];

  it.each(rows)("$name", async ({ zone, lead, old, edit, next, kept, moved }) => {
    const iso = (day: number, time: string) =>
      new Date(`2026-11-${day}T${time}:00${zone.offset}`).toISOString();
    const t = await setup("commit", {
      "calendar.time_zone": zone.zone,
      "routine.sleep.start": old,
      "routine.bedtime_lead_minutes": lead,
    });
    t.atInstant(iso(edit[0], edit[1]));
    await t.put("sleep", { time: next });
    // The jobs run every minute: after the midnight that follows the edit, then after the old and the new bedtimes.
    const after = (instant: string) => new Date(Date.parse(instant) + 60_000).toISOString();
    const ticks = [iso(edit[0] + 1, "00:05"), after(iso(kept, old)), after(iso(moved, next))];
    for (const tick of ticks.sort()) {
      if (tick > iso(edit[0], edit[1])) await t.sleepTick(tick);
    }
    expect(await t.bedtimeOf(`2026-11-${kept}`)).toBe(iso(kept, old));
    expect(await t.bedtimeOf(`2026-11-${moved}`)).toBe(iso(moved, next));
  });

  it("still raises tonight's fault for a bedtime after midnight", async () => {
    const t = await setup("commit", { "routine.sleep.start": "00:30" });
    t.at(23, "23:10");
    await t.put("sleep", { time: "22:00" });
    await t.browse(24, "00:26", "00:54");
    expect(t.faults("sleep")).toHaveLength(1);
  });
});

describe("a lapsed hold stays for the days it covered (#1733)", () => {
  const def: RoutineDef = {
    userId: "u1",
    id: "lunch",
    kind: "meal",
    name: null,
    time: "11:30",
    leadMinutes: 0,
    level: "commit",
    commit: { method: "button", graceMinutes: 15, faultWeight: 2 },
    window: { from: "11:30", to: "13:30", durationMinutes: 30 },
  };
  const edit = (before: RoutineDef, patch: Partial<RoutineDef>, day: number, weekEnd: number) =>
    holdLoosening(
      before,
      { ...before, ...patch },
      new Date(local(day, "09:00")),
      new Date(local(weekEnd, "00:00")),
      {},
    );
  const grace = (graceMinutes: number) => ({ commit: { ...def.commit, graceMinutes } });
  const loosened = edit(def, grace(60), 9, 16);

  // [name, the later edit made on the 23rd, grace on the 10th, the 17th and the 30th]
  it.each([
    ["a rename", { name: "Noon" }, 15, 60, 60],
    ["another loosening", grace(90), 15, 60, 90],
    ["a tightening", grace(5), 5, 5, 5],
  ])("%s", (_name, patch, first, second, third) => {
    const later = edit(loosened, patch, 23, 30);
    const on = (day: number) =>
      effectiveDef(later, Date.parse(local(day, "00:00"))).commit.graceMinutes;
    expect([on(10), on(17), on(30)]).toEqual([first, second, third]);
  });
});

// Nights are stored by the local date of the bedtime, so the first evening with a bedtime before
// midnight shares its date with the last night after midnight (#1735).
describe("a bedtime moved across midnight keeps a night for every evening (#1735)", () => {
  const SAIGON = { zone: "Asia/Ho_Chi_Minh", offset: "+07:00" };
  const NEW_YORK = { zone: "America/New_York", offset: "-05:00" };
  const QUARTER_MS = 15 * 60_000;
  /** UTC ISO of `[day, local time]`; days past 30 roll over into December. */
  const instant = (offset: string, [day, time]: [number, string]) => {
    const date = new Date(Date.UTC(2026, 10, day)).toISOString().slice(0, 10);
    return new Date(`${date}T${time}:00${offset}`).toISOString();
  };
  const sleepSetup = async (zone: typeof SAIGON, old: string, lead: number) => {
    const t = await setup("commit", {
      "calendar.time_zone": zone.zone,
      "routine.sleep.start": old,
      "routine.bedtime_lead_minutes": lead,
    });
    /** Runs the sleep job every quarter hour from `from` to `to`. */
    const run = async (from: [number, string], to: [number, string]) => {
      const end = Date.parse(instant(zone.offset, to));
      for (let ms = Date.parse(instant(zone.offset, from)); ms <= end; ms += QUARTER_MS) {
        await t.sleepTick(new Date(ms).toISOString());
      }
    };
    const reminders = () =>
      t.events
        .filter((e) => e.type === "routine.reminder_due")
        .map((e) => ({ id: e.id, ...(e.payload as { routine: string; dueAt: string }) }))
        .filter((e) => e.routine === "sleep");
    return { ...t, run, reminders };
  };

  interface Row {
    name: string;
    zone: typeof SAIGON;
    lead: number;
    old: string;
    edit: [number, string];
    next: string;
    /** Last tick. */
    until: [number, string];
    /** The bedtime of each evening from the one of the edit on. */
    bedtimes: [number, string][];
  }
  // prettier-ignore
  const rows: Row[] = [
    { name: "earlier, edited the evening before", zone: SAIGON, lead: 30, old: "00:30", edit: [23, "23:15"], next: "22:00", until: [25, "23:00"], bedtimes: [[24, "00:30"], [24, "22:00"], [25, "22:00"]] },
    { name: "earlier, another zone", zone: NEW_YORK, lead: 30, old: "00:30", edit: [23, "23:15"], next: "22:00", until: [25, "23:00"], bedtimes: [[24, "00:30"], [24, "22:00"], [25, "22:00"]] },
    { name: "earlier, edited in the afternoon", zone: SAIGON, lead: 30, old: "00:30", edit: [23, "13:00"], next: "23:00", until: [24, "23:30"], bedtimes: [[24, "00:30"], [24, "23:00"]] },
    { name: "earlier, edited during the night", zone: SAIGON, lead: 0, old: "00:30", edit: [23, "00:45"], next: "22:00", until: [23, "23:00"], bedtimes: [[23, "00:30"], [23, "22:00"]] },
    { name: "later, on the last evening of the week", zone: SAIGON, lead: 30, old: "00:30", edit: [29, "23:15"], next: "03:00", until: [31, "04:00"], bedtimes: [[30, "00:30"], [31, "03:00"]] },
    { name: "later, on the last afternoon of the week", zone: SAIGON, lead: 30, old: "00:30", edit: [29, "13:00"], next: "03:00", until: [31, "04:00"], bedtimes: [[30, "00:30"], [31, "03:00"]] },
    { name: "later, on the last evening, another zone", zone: NEW_YORK, lead: 90, old: "00:30", edit: [29, "22:00"], next: "03:00", until: [31, "04:00"], bedtimes: [[30, "00:30"], [31, "03:00"]] },
    // Edited after the wake time: the night of that date is over, the coming one is the next.
    { name: "earlier, at 09:00 mid-week", zone: SAIGON, lead: 30, old: "00:30", edit: [25, "09:00"], next: "22:00", until: [27, "23:00"], bedtimes: [[26, "00:30"], [26, "22:00"], [27, "22:00"]] },
    { name: "earlier, at 09:00 on the last day of the week", zone: SAIGON, lead: 30, old: "00:30", edit: [29, "09:00"], next: "22:00", until: [30, "23:00"], bedtimes: [[30, "00:30"], [30, "22:00"]] },
    { name: "later, at 09:00 mid-week", zone: SAIGON, lead: 30, old: "00:30", edit: [25, "09:00"], next: "03:00", until: [31, "04:00"], bedtimes: [[26, "00:30"], [27, "00:30"], [28, "00:30"], [29, "00:30"], [30, "03:00"], [31, "03:00"]] },
    { name: "later, at 09:00 on the last day of the week", zone: SAIGON, lead: 30, old: "00:30", edit: [29, "09:00"], next: "03:00", until: [31, "04:00"], bedtimes: [[30, "00:30"], [31, "03:00"]] },
    { name: "later, at 09:00 on the last day, another zone", zone: NEW_YORK, lead: 30, old: "00:30", edit: [29, "09:00"], next: "03:00", until: [31, "04:00"], bedtimes: [[30, "00:30"], [31, "03:00"]] },
    { name: "before midnight, at 08:00", zone: SAIGON, lead: 30, old: "23:00", edit: [25, "08:00"], next: "22:00", until: [26, "22:30"], bedtimes: [[25, "23:00"], [26, "22:00"]] },
  ];

  it.each(rows)("$name", async ({ zone, lead, old, edit, next, until, bedtimes }) => {
    const t = await sleepSetup(zone, old, lead);
    // The night of the edit may already be open before it.
    await t.run([edit[0] - 1, "12:00"], edit);
    const before = t.reminders().length;
    t.atInstant(instant(zone.offset, edit));
    await t.put("sleep", { time: next });
    await t.run(edit, until);
    const after = t.reminders();
    const due = (b: [number, string]) =>
      new Date(Date.parse(instant(zone.offset, b)) - lead * 60_000).toISOString();
    // The bedtimes after the edit, also one already reminded when it was made.
    const expected = bedtimes.map(due);
    expect(after.map((r) => r.dueAt).filter((d) => d >= expected[0]!)).toEqual(expected);
    expect(after.length).toBeGreaterThanOrEqual(before);
    expect(new Set(after.map((r) => r.id)).size).toBe(after.length);
  });

  // Moved to 22:00 on the 23rd, so the 24th has the nights of 00:30 and of 22:00.
  // [name, evenings browsed past bedtime, faults, week mark of the 24th]
  it.each([
    ["both evenings", ["00:30", "22:00"], 2, "late"],
    ["only the old night", ["00:30"], 1, "late"],
    ["only the new night", ["22:00"], 1, "late"],
    ["neither", [], 0, "kept"],
  ] as const)("faults and marks each night: %s", async (_name, browsed, faults, mark) => {
    const t = await sleepSetup(SAIGON, "00:30", 30);
    t.at(23, "23:15");
    await t.put("sleep", { time: "22:00" });
    await t.run([23, "23:30"], [24, "00:00"]);
    if ((browsed as readonly string[]).includes("00:30")) await t.browse(24, "00:26", "00:54");
    await t.run([24, "01:00"], [24, "21:45"]);
    if ((browsed as readonly string[]).includes("22:00")) await t.browse(24, "21:56", "22:24");
    await t.run([24, "22:30"], [24, "23:45"]);
    const events = t.events.filter((e) => e.type === "routine.late_detected");
    expect(events).toHaveLength(faults);
    expect(new Set(events.map((e) => e.id)).size).toBe(faults);
    t.at(25, "11:00");
    expect(await t.mark("sleep", "2026-11-24")).toBe(mark);
  });

  it.each(["22:00", "03:00"])(
    "still raises the fault of the coming night after a 09:00 move to %s",
    async (time) => {
      const t = await sleepSetup(SAIGON, "00:30", 30);
      t.at(29, "09:00");
      await t.put("sleep", { time });
      await t.run([29, "09:15"], [30, "00:15"]);
      await t.browse(30, "00:26", "00:54");
      expect(t.events.filter((e) => e.type === "routine.late_detected")).toHaveLength(1);
    },
  );

  // Moved from 00:30 to 03:00 on Sunday the 29th at 09:00; the old time is kept until Monday 12:30.
  // [name, edit on Monday the 30th, local time of it, bedtimes of Monday evening and the next Monday]
  it.each([
    ["a rename in the morning", { name: "Bed" }, "09:00", "03:00", "03:00"],
    ["a rename before the old bedtime", { name: "Bed" }, "00:10", "03:00", "03:00"],
    ["a later move in the morning", { time: "04:00" }, "09:00", "03:00", "04:00"],
  ])("does not hold the old bedtime another week after %s", async (_n, edit, at, first, later) => {
    const t = await sleepSetup(SAIGON, "00:30", 30);
    t.at(29, "09:00");
    await t.put("sleep", { time: "03:00" });
    await t.run([29, "09:15"], [30, "00:00"]);
    t.at(30, at);
    await t.put("sleep", edit);
    await t.run([30, at === "00:10" ? "00:15" : at], [31, "05:00"]);
    await t.run([37, "12:00"], [38, "05:00"]);
    const due = t.reminders().map((r) => r.dueAt);
    const bedtime = (b: [number, string]) =>
      new Date(Date.parse(instant(SAIGON.offset, b)) - 30 * 60_000).toISOString();
    expect(due).toContain(bedtime([31, first]));
    expect(due).toContain(bedtime([38, later]));
  });

  it("does not open a second night for a small edit of the same evening", async () => {
    const t = await setup("track");
    await t.sleepTick(local(23, "22:45"));
    t.at(23, "22:50");
    await t.put("sleep", { time: "23:30" });
    await t.sleepTick(local(23, "23:15"));
    expect(t.events.filter((e) => e.type === "routine.reminder_due")).toHaveLength(1);
    expect(await t.bedtimeOf("2026-11-23")).toBe(local(23, "23:00"));
  });
});

// The card says what is enforced now and when an edited value takes over (MW-758, ADR 0159).
describe("the routine view shows what is held (#1741)", () => {
  const weekStart = local(30, "00:00");
  const chosen = {
    method: "button",
    graceMinutes: 15,
    faultWeight: 2,
    time: "11:30",
    dueTime: "13:30",
  };
  const held = (...fields: string[]) =>
    fields.map((field) => ({ field, effectiveFrom: weekStart }));

  interface Row {
    name: string;
    edits: object[];
    inForce: Partial<typeof chosen>;
    heldChanges: { field: string; effectiveFrom: string }[];
    level?: string;
    editAt?: string;
  }
  const grace = (graceMinutes: number) => ({ commit: { graceMinutes } });
  const weight = (faultWeight: number) => ({ commit: { faultWeight } });
  // prettier-ignore
  const rows: Row[] = [
    { name: "nothing edited", edits: [], inForce: {}, heldChanges: [] },
    { name: "a longer grace", edits: [grace(90)], inForce: {}, heldChanges: held("graceMinutes") },
    { name: "a lower weight", edits: [weight(1)], inForce: {}, heldChanges: held("faultWeight") },
    { name: "a tightening", edits: [{ commit: { graceMinutes: 5, faultWeight: 5 } }], inForce: { graceMinutes: 5, faultWeight: 5 }, heldChanges: [] },
    { name: "tightened, then loosened", edits: [grace(5), grace(90)], inForce: { graceMinutes: 5 }, heldChanges: held("graceMinutes") },
    { name: "one loosened, one tightened", edits: [{ commit: { graceMinutes: 90, faultWeight: 5 } }], inForce: { faultWeight: 5 }, heldChanges: held("graceMinutes") },
    { name: "loosened, then set back", edits: [grace(90), grace(15)], inForce: {}, heldChanges: [] },
    { name: "a later time", edits: [{ time: "14:00" }], inForce: {}, heldChanges: held("time") },
    { name: "an earlier time already past today", edits: [{ time: "09:00" }], editAt: "12:00", inForce: {}, heldChanges: [{ field: "time", effectiveFrom: local(24, "00:00") }] },
    { name: "several fields, in order", edits: [{ time: "14:00", commit: { graceMinutes: 90, faultWeight: 1 } }], inForce: {}, heldChanges: held("time", "graceMinutes", "faultWeight") },
    { name: "two different days", edits: [{ time: "09:00", commit: { graceMinutes: 90 } }], editAt: "12:00", inForce: {}, heldChanges: [{ field: "time", effectiveFrom: local(24, "00:00") }, ...held("graceMinutes")] },
    { name: "at track", level: "track", edits: [{ time: "14:00", commit: { graceMinutes: 90, faultWeight: 1 } }], inForce: { time: "14:00", dueTime: "16:00", graceMinutes: 90, faultWeight: 1 }, heldChanges: [] },
  ];

  it.each(rows)("$name", async ({ edits, inForce, heldChanges, level, editAt }) => {
    const t = await setup(level);
    if (editAt) {
      await t.tick(23, "11:31");
      t.at(23, editAt);
    }
    let returned: RoutineView | undefined;
    for (const edit of edits) returned = await t.put("lunch", edit);
    const card = await t.card("lunch");
    expect(RoutineViewSchema.safeParse(card).success).toBe(true);
    expect(card.inForce).toEqual({ ...chosen, ...inForce });
    expect(card.heldChanges).toEqual(heldChanges);
    if (returned) {
      expect(returned.inForce).toEqual(card.inForce);
      expect(returned.heldChanges).toEqual(card.heldChanges);
    }
  });

  it("keeps the choice in `time` and `commit`", async () => {
    const t = await setup();
    const card = await t.put("lunch", { time: "14:00", ...grace(90) });
    expect(card).toMatchObject({ time: "14:00", commit: { graceMinutes: 90 } });
  });

  it("shows the new values when read at the week start", async () => {
    const t = await setup();
    await t.put("lunch", grace(90));
    const card = await t.card("lunch", weekStart);
    expect(card.inForce.graceMinutes).toBe(90);
    expect(card.heldChanges).toEqual([]);
  });

  // Grace counts from the window end of a meal, from the routine time otherwise (MW-766).
  it("gives the window end of a meal as the time grace counts from", async () => {
    const t = await setup();
    const card = await t.card("lunch");
    expect(card.inForce).toMatchObject({ time: "11:30", dueTime: "13:30" });
  });

  it.each(["wake", "sleep", "user"])("counts grace from the time of a %s routine", async (id) => {
    const t = await setup();
    let routineId = id;
    if (id === "user") {
      const res = await t.create({ name: "Exercise", time: "17:30", level: "commit" });
      routineId = res.id;
    }
    const card = await t.card(routineId);
    expect(card.inForce.dueTime).toBe(card.inForce.time);
  });

  it("keeps the old window end while a moved meal time is held", async () => {
    const t = await setup();
    await t.put("lunch", { time: "14:00" });
    expect((await t.card("lunch")).inForce).toMatchObject({ time: "11:30", dueTime: "13:30" });
    const next = await t.card("lunch", weekStart);
    expect(next.inForce).toMatchObject({ time: "14:00", dueTime: "16:00" });
  });

  it("moves the window end at once below commit", async () => {
    const t = await setup("track");
    const card = await t.put("lunch", { time: "14:00" });
    expect(card.inForce).toMatchObject({ time: "14:00", dueTime: "16:00" });
  });

  it("returns both for a new routine", async () => {
    const t = await setup();
    const card = await t.card("wake");
    expect(card.inForce).toMatchObject({ time: "07:00", method: "photo_challenge" });
    expect(card.heldChanges).toEqual([]);
  });

  it("holds the wake-up photo against the button", async () => {
    const t = await setup();
    const card = await t.put("wake", { commit: { method: "button" } });
    expect(card.inForce.method).toBe("photo_challenge");
    expect(card.heldChanges).toEqual(held("method"));
  });

  // [name, old bedtime, edit at, new bedtime, the instant the new one takes over]
  it.each([
    ["later, mid-week", "23:00", [23, "09:00"], "23:45", weekStart],
    [
      "later, on the last evening of the week",
      "00:30",
      [29, "23:15"],
      "03:00",
      new Date(Date.parse(local(30, "00:30")) + NIGHT_SPAN_MS).toISOString(),
    ],
    [
      "earlier",
      "23:00",
      [23, "09:00"],
      "22:00",
      new Date(Date.parse(local(23, "23:00")) + NIGHT_SPAN_MS).toISOString(),
    ],
  ] as const)("a bedtime moved %s", async (_name, old, [day, at], time, effectiveFrom) => {
    const t = await setup("commit", { "routine.sleep.start": old });
    t.at(day, at);
    const card = await t.put("sleep", { time });
    expect(card.inForce.time).toBe(old);
    expect(card.heldChanges).toEqual([{ field: "time", effectiveFrom }]);
  });

  it("reads a meal method switch stored before `held`", async () => {
    const t = await setup();
    await t.storedDef("lunch", {
      commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 2 },
      buttonUntil: weekStart,
    });
    const card = await t.card("lunch");
    expect(card.inForce.method).toBe("button");
    expect(card.heldChanges).toEqual(held("method"));
  });
});
