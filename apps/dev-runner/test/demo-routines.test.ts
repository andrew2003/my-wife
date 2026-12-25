import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { createMemoryStore } from "@my-wife/identity";
import { MemoryIngestStore } from "@my-wife/ingest";
import {
  createMemoryLedgerStore,
  createMemoryPlanStore,
  createMemoryRoutineStore,
  createMemorySessionStore,
  createMemoryWakeStore,
  createTimetableRows,
  type ScheduleDemoStores,
} from "@my-wife/schedule";
import { seedDemoData } from "../src/demo-data";
import { buildDemoFaults } from "../src/demo-faults";
import {
  createDemoSleepStore,
  seedDemoRoutineCards,
  seedDemoRoutineFacts,
} from "../src/demo-routines";
import { DEMO_USER_ID, createDemoWorld, resetDemoState } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const user = { "x-user-id": DEMO_USER_ID };

interface Card {
  id: string;
  name: string | null;
  time: string;
  level: string;
  leadMinutes: number;
  commit: { method: string; graceMinutes: number; faultWeight: number };
  week: { date: string; mark: string }[];
  streak: number;
  inForce: { time: string; method: string; graceMinutes: number; faultWeight: number };
  heldChanges: { field: string; effectiveFrom: string }[];
}

describe("demo seed of the Routines artboard", () => {
  let runner: Runner;
  let cards: Record<string, Card>;
  let order: string[];

  beforeAll(async () => {
    const identityStore = createMemoryStore();
    await resetDemoState({ store: identityStore, world: createDemoWorld(), now: NOW });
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
      now: () => NOW,
      locale: "en",
      budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
      planStore,
      receipts: new MemoryIngestStore(),
      schedule,
    });
    const sleep = createDemoSleepStore();
    seedDemoRoutineFacts({ wake: schedule.wake, sleep, userId: DEMO_USER_ID, now: NOW });
    runner = await startAll(config, {
      ephemeralPorts: true,
      identity: { store: identityStore },
      schedule: {
        now: () => NOW,
        planStore,
        sessionStore: schedule.sessions,
        wakeStore: schedule.wake,
        routineStore: schedule.routines,
        ledgerStore: schedule.ledger,
        timetableRows: schedule.timetableRows,
        sleepStore: sleep,
      },
    });
    await seedDemoRoutineCards({
      scheduleUrl: runner.urls.schedule,
      identityUrl: runner.urls.identity,
      userId: DEMO_USER_ID,
      locale: "en",
    });
    // A second run changes nothing.
    await seedDemoRoutineCards({
      scheduleUrl: runner.urls.schedule,
      identityUrl: runner.urls.identity,
      userId: DEMO_USER_ID,
      locale: "en",
    });
    const res = await fetch(`${runner.urls.schedule}/routines`, { headers: user });
    const list = ((await res.json()) as { data: { routines: Card[] } }).data.routines;
    order = list.map((c) => c.id);
    cards = Object.fromEntries(list.map((c) => [c.id, c]));
  });

  afterAll(async () => {
    await runner?.stop();
  });

  it("lists the cards in the canvas order, breakfast deleted", () => {
    expect(order.map((id) => cards[id]!.name ?? id)).toEqual([
      "wake",
      "sleep",
      "lunch",
      "dinner",
      "Exercise",
    ]);
  });

  it("gives bedtime, the meals and Exercise no grace", () => {
    const grace = order.slice(1).map((id) => cards[id]!.commit.graceMinutes);
    expect(grace).toEqual([0, 0, 0, 0]);
  });

  const marks = (id: string) => cards[id]!.week.map((d) => d.mark);

  it("puts wake-up at commit with a photo challenge, 15 minutes of grace and weight 1", () => {
    expect(cards.wake).toMatchObject({
      time: "06:30",
      level: "commit",
      commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 1 },
    });
  });

  it("holds no change on any card, so wake-up enforces what it shows", () => {
    expect(cards.wake!.inForce.faultWeight).toBe(1);
    expect(order.map((id) => cards[id]!.heldChanges)).toEqual(order.map(() => []));
  });

  it("puts bedtime at track with web activity and a reminder 30 minutes before", () => {
    expect(cards.sleep).toMatchObject({
      time: "23:00",
      level: "track",
      leadMinutes: 30,
      commit: { method: "web_activity" },
    });
  });

  it("puts lunch and dinner at remind and adds the Exercise routine at off", () => {
    expect([cards.lunch, cards.dinner].map((c) => [c!.time, c!.level])).toEqual([
      ["12:00", "remind"],
      ["19:00", "remind"],
    ]);
    const custom = Object.values(cards).filter((c) => c.name !== null);
    expect(custom.map((c) => [c.name, c.time, c.level, c.leadMinutes])).toEqual([
      ["Exercise", "17:30", "off", 10],
    ]);
    expect(order.at(-1)).toBe(custom[0]!.id);
  });

  it("draws the week strip of the artboard, decided by code from the recorded facts", () => {
    // Monday to Sunday of Saturday 28/11: Thursday late; the strip is empty after today.
    expect(marks("wake")).toEqual(["kept", "kept", "kept", "late", "kept", "kept", "none"]);
    // Wednesday's night went past bedtime; Friday's night is not over before 11:00 on Saturday.
    expect(marks("sleep")).toEqual(["kept", "kept", "late", "kept", "none", "none", "none"]);
    for (const id of ["lunch", "dinner", ...order.filter((i) => i.startsWith("custom_"))]) {
      expect(marks(id)).toEqual(Array(7).fill("none"));
    }
  });

  it("counts the on-time wake streak from Friday and today, Thursday being late", () => {
    expect(cards.wake!.streak).toBe(2);
  });

  it("shows today's challenge, three fingers, passed at 06:31 and on time", async () => {
    const res = await fetch(`${runner.urls.schedule}/wake/today`, { headers: user });
    const { wake } = ((await res.json()) as { data: { wake: Record<string, unknown> } }).data;
    expect(wake).toMatchObject({
      state: "graded",
      grade: "pass",
      wakeTime: "2026-11-27T23:31:00.000Z",
      minutesLate: 1,
      onTime: true,
      messageKey: "routine.wake_challenge.fingers",
      params: { n: 3 },
    });
  });

  it("has one routine fault in an earlier week: no wake-up photo on Saturday 07/11", () => {
    const routine = buildDemoFaults(NOW, "en").filter((f) =>
      ["wake_late", "bedtime_missed", "routine_missed"].includes(f.entry.type),
    );
    const week = routine.filter((f) => f.entry.weekFirstDay === "2026-11-02");
    expect(week).toHaveLength(1);
    expect(week[0]!.entry).toMatchObject({
      type: "wake_late",
      occurredAt: "2026-11-06T23:45:00.000Z",
      block: { expectedAt: "2026-11-06T23:30:00.000Z", actualAt: null },
    });
  });
});
