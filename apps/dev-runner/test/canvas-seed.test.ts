import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { MemoryIngestStore } from "@my-wife/ingest";
import { loadConfig } from "@my-wife/config";
import {
  createApp as createSchedule,
  createMemoryLedgerStore,
  createMemoryPlanStore,
  createMemoryRoutineStore,
  createMemorySessionStore,
  createMemoryWakeStore,
  createTimetableRows,
  DEMO_SCHEDULE_SETTINGS,
  type ScheduleDemoStores,
} from "@my-wife/schedule";
import { DEMO_RECEIPT_ID, DEMO_BANK_ACCOUNT_NUMBER, seedDemoData } from "../src/demo-data";
import { PROBE_PATHS } from "../src/api-probe";
import { DEMO_USER_ID } from "../src/demo-state";

const NOW = new Date("2026-11-27T01:00:00.000Z");
/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const WEB = join(__dirname, "../../web");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (["node_modules", ".next", "test", "e2e"].includes(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|json)$/.test(name) ? [path] : [];
  });
}

describe("canvas demo seed", () => {
  it("uses a made-up bank account, in the reserved 999 range, for the receipt", async () => {
    expect(DEMO_BANK_ACCOUNT_NUMBER).toMatch(/^999\d{7}$/);
    const receipts = new MemoryIngestStore();
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => NOW,
      locale: "vi",
      budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
      planStore: createMemoryPlanStore(),
      receipts,
    });
    const receipt = await receipts.findById(DEMO_RECEIPT_ID);
    expect(DEMO_BANK_ACCOUNT_NUMBER.endsWith(receipt?.fields?.bankAccountHint ?? "!")).toBe(true);
  });

  it("has no invitation route left in the probe", () => {
    expect(PROBE_PATHS.filter((p) => p.includes("invitation"))).toEqual([]);
  });

  it("never renders the demo sign-in helper in the web UI", () => {
    const hits = sources(WEB).filter((f) =>
      /DEMO_LOGIN|demo-login|:4100/.test(readFileSync(f, "utf8")),
    );
    expect(hits).toEqual([]);
  });

  describe("schedule sample data of the Schedule artboard", () => {
    async function seeded(locale: "vi" | "en" = "en") {
      const planStore = createMemoryPlanStore();
      const schedule: ScheduleDemoStores = {
        sessions: createMemorySessionStore(),
        wake: createMemoryWakeStore(),
        routines: createMemoryRoutineStore(),
        ledger: createMemoryLedgerStore(),
        timetableRows: createTimetableRows(),
      };
      await seedDemoData({
        userId: DEMO_USER_ID,
        now: () => CANVAS_NOW,
        locale,
        budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
        planStore,
        receipts: new MemoryIngestStore(),
        schedule,
      });
      const app = await createSchedule(config, {
        now: () => CANVAS_NOW,
        planStore,
        sessionStore: schedule.sessions,
        wakeStore: schedule.wake,
        routineStore: schedule.routines,
        ledgerStore: schedule.ledger,
        timetableRows: schedule.timetableRows,
        readSettings: async () => ({ ...DEMO_SCHEDULE_SETTINGS }),
      });
      const get = async (url: string) =>
        (await app.inject({ method: "GET", url, headers: { "x-user-id": DEMO_USER_ID } })).json()
          .data;
      return { app, get, planStore };
    }

    it("gives 28 November six blocks in canvas order and state", async () => {
      const { get } = await seeded();
      const day = await get("/timetable-rows/day/2026-11-28");
      const rows = day.blocks.map((b: any) => ({
        start: b.start,
        end: b.end,
        name: b.name,
        type: b.type,
        displayType: b.displayType,
        monitored: b.monitored,
        repeatDays: b.repeatDays,
        state: b.occurrence.state,
        minutesLate: b.occurrence.minutesLate,
        checkin: b.occurrence.routine?.checkinKind ?? null,
        reminderAt: b.occurrence.routine?.reminderAt ?? null,
      }));
      expect(rows.map((r: any) => [r.start, r.name, r.state])).toEqual([
        ["06:30", "Wake up and take a photo", "done"],
        ["08:30", "Review the weekly plan", "missed"],
        ["09:00", "Deep work block", "in_progress"],
        ["12:00", "Lunch", "upcoming"],
        ["14:00", "Study English", "upcoming"],
        ["23:00", "Go to bed", "upcoming"],
      ]);
      expect(rows[0]).toMatchObject({
        type: "routine_block",
        end: "06:45",
        minutesLate: 0,
        checkin: "wake_photo",
      });
      expect(rows[1]).toMatchObject({
        type: "task",
        end: "08:50",
        minutesLate: 20,
        monitored: false,
      });
      expect(rows[2]).toMatchObject({
        type: "task",
        end: "10:30",
        monitored: true,
        // Current with no session yet: the lateness is read from the clock (09:00 to 09:35).
        minutesLate: 35,
        repeatDays: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
      });
      // The six types the Timetable artboard draws.
      expect(rows.map((r: any) => r.displayType)).toEqual([
        "routine",
        "work",
        "work",
        "routine",
        "study",
        "routine",
      ]);
      expect(rows[3]).toMatchObject({ type: "routine_block", checkin: "reminder_only" });
      expect(rows[4]).toMatchObject({ type: "task", end: "15:00" });
      expect(rows[5]).toMatchObject({
        type: "routine_block",
        end: "23:15",
        reminderAt: "2026-11-28T15:30:00.000Z",
      });
    });

    it("uses the Vietnamese canvas names under the vi locale", async () => {
      const { get } = await seeded("vi");
      const day = await get("/timetable-rows/day/2026-11-28");
      expect(day.blocks.map((b: any) => b.name)).toEqual([
        "Thức dậy và chụp ảnh",
        "Xem lại kế hoạch tuần",
        "Khối làm việc sâu",
        "Ăn trưa",
        "Học tiếng Anh",
        "Đi ngủ",
      ]);
    });

    it("gives the days of the open week their outcomes", async () => {
      const { get } = await seeded();
      const days = await get("/timetable-rows/days?from=2026-11-23&to=2026-11-29");
      expect(days.days.map((d: any) => [d.date.slice(8), d.outcome])).toEqual([
        ["23", "all_done"],
        ["24", "all_done"],
        ["25", "all_done"],
        ["26", "something_late"],
        ["27", "all_done"],
        ["28", "something_late"],
        ["29", "nothing_yet"],
      ]);
    });

    it("draws the earlier weeks of November as the canvas month does", async () => {
      const { get } = await seeded();
      const { days } = await get("/timetable-rows/days?from=2026-11-01&to=2026-11-25");
      expect(days).toHaveLength(25);
      const notOnTime = days
        .filter((d: any) => d.outcome !== "all_done")
        .map((d: any) => [d.date, d.outcome]);
      expect(notOnTime).toEqual([["2026-11-12", "something_late"]]);
    });

    it("fills the review tab of the open week", async () => {
      const { get, planStore } = await seeded();
      const week = (await get("/weeks/current")).week;
      expect(week.firstDay).toBe("2026-11-23");
      const { review } = await get(`/weeks/${week.id}/review`);
      expect(review.open).toBe(true);
      expect(review.tasks).toMatchObject({ completed: 26, planned: 35 });
      expect(review.tasks.perDay.map((d: any) => [d.completed, d.planned])).toEqual([
        [5, 5],
        [5, 5],
        [5, 5],
        [4, 5],
        [5, 5],
        [2, 5],
        [0, 5],
      ]);
      expect(review.late.count).toBe(1);
      expect(review.focus.minutes).toBe(450);
      expect(review.faults).toMatchObject({ totalPoints: 1, scaleMax: 10, cleanWeekStreak: 2 });
      expect(planStore.allWeeks()).toHaveLength(3);
      expect(review.notes.wentWell).toEqual([
        { messageKey: "schedule.review.well.wake_on_time", params: { days: 6, of: 6 } },
        {
          messageKey: "schedule.review.well.block_streak",
          params: { block: "Deep work block", days: 5, of: 6 },
        },
      ]);
      expect(review.notes.watchOut).toEqual([
        {
          messageKey: "schedule.review.watch.late_start",
          params: { weekday: "thursday", block: "Deep work block" },
        },
        {
          messageKey: "schedule.review.watch.late_today",
          params: { block: "Review the weekly plan", minutes: 20 },
        },
      ]);
    });

    it("is idempotent", async () => {
      const planStore = createMemoryPlanStore();
      const schedule: ScheduleDemoStores = {
        sessions: createMemorySessionStore(),
        wake: createMemoryWakeStore(),
        routines: createMemoryRoutineStore(),
        ledger: createMemoryLedgerStore(),
        timetableRows: createTimetableRows(),
      };
      const run = () =>
        seedDemoData({
          userId: DEMO_USER_ID,
          now: () => CANVAS_NOW,
          locale: "en",
          budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
          planStore,
          receipts: new MemoryIngestStore(),
          schedule,
        });
      await run();
      const tasks = planStore.allTasks().length;
      await run();
      expect(planStore.allTasks()).toHaveLength(tasks);
      expect(
        schedule.timetableRows.list(DEMO_USER_ID, {
          today: "2026-11-28",
          effectiveFrom: "",
          effectiveDate: "",
        }),
      ).toHaveLength(6);
    });
  });
});

describe("canvas demo clock", () => {
  it("is passed to the budget service by the dev runner entry point", () => {
    const main = readFileSync(join(__dirname, "../src/main.ts"), "utf8");
    expect(main).toMatch(/budget: \{[^}]*demoNow \? \{ now \} : \{\}/);
  });
});
