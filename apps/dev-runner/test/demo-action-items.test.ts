import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { ActionItemsResponseSchema, type ActionItemView } from "@my-wife/contracts";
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
import { createDemoCalendar, InMemoryLinkStore, seedDemoCalendar } from "@my-wife/sync";
import { seedDemoActionItems } from "../src/demo-action-items";
import { seedDemoData } from "../src/demo-data";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

describe("demo action items of the Notifications artboard", () => {
  let runner: Runner;
  let items: ActionItemView[];
  let view: { doneTodayCount: number; nextItemCount: number | null };

  beforeAll(async () => {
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
      locale: "vi",
      budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
      planStore,
      receipts: new MemoryIngestStore(),
      schedule,
    });
    const links = new InMemoryLinkStore();
    const calendar = createDemoCalendar({ links });
    await seedDemoCalendar({ links, coordinator: calendar, userId: DEMO_USER_ID, now: NOW });
    runner = await startAll(config, {
      ephemeralPorts: true,
      sync: { links, coordinator: calendar, now: () => NOW },
      schedule: {
        now: () => NOW,
        planStore,
        sessionStore: schedule.sessions,
        wakeStore: schedule.wake,
        routineStore: schedule.routines,
        ledgerStore: schedule.ledger,
        timetableRows: schedule.timetableRows,
      },
    });
    await seedDemoActionItems({ runner, calendar, userId: DEMO_USER_ID, now: NOW });
    const res = await fetch(`${runner.urls.notify}/action-items`, {
      headers: { "x-user-id": DEMO_USER_ID },
    });
    const body = ActionItemsResponseSchema.parse(await res.json());
    items = body.ok ? body.data.items : [];
    view = {
      doneTodayCount: body.ok ? body.data.doneTodayCount : -1,
      nextItemCount: body.ok ? (body.data.nextDigest?.itemCount ?? null) : null,
    };
  });

  afterAll(async () => {
    await runner?.stop();
  });

  it("has the six drawn items with their time and urgency", () => {
    const rows = items
      .map((i) => [i.kind, i.openedAt, i.urgent, i.link, i.title.key])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(rows).toEqual([
      [
        "calendar_not_connected",
        "2026-11-20T13:00:00.000Z",
        true,
        "/schedule/calendar",
        "sync.calendar.action.not_connected",
      ],
      [
        "commitment_unsigned",
        "2026-11-26T14:10:00.000Z",
        true,
        "/budget/sheet",
        "budget.action.commitment_unsigned",
      ],
      ["penalty_due", "2026-11-22T17:00:00.000Z", true, "/penalties", "rules.action.penalty_due"],
      [
        "setup_incomplete",
        "2026-11-16T02:00:00.000Z",
        false,
        "/settings",
        "identity.action.setup_questions",
      ],
      ["task_late", "2026-11-28T01:50:00.000Z", true, "/schedule", "schedule.action.task_late"],
      [
        "transaction_unassigned",
        "2026-11-28T01:02:00.000Z",
        true,
        "/anomalies",
        "budget.action.transaction_unassigned",
      ],
    ]);
  });

  it("carries the values the artboard shows", () => {
    const params = Object.fromEntries(items.map((i) => [i.kind, i.title.params]));
    expect(params).toMatchObject({
      transaction_unassigned: { amountVnd: 40_000 },
      task_late: { task: "Xem lại kế hoạch tuần", minutes: 20 },
      penalty_due: { amountVnd: 50_000, dueDate: "2026-11-30" },
      commitment_unsigned: { fromDate: "2026-12-14", toDate: "2027-01-10" },
      calendar_not_connected: { provider: "Apple" },
    });
  });

  it("marks the unassigned expense and the late task as messaged separately", () => {
    const messaged = Object.fromEntries(items.map((i) => [i.kind, i.messagedAt]));
    expect(messaged).toEqual({
      calendar_not_connected: null,
      commitment_unsigned: null,
      penalty_due: null,
      setup_incomplete: null,
      task_late: "2026-11-28T01:50:00.000Z",
      transaction_unassigned: "2026-11-28T01:05:00.000Z",
    });
  });

  it("leaves four items for the next digest and nothing done today", () => {
    expect(items.filter((i) => i.inNextDigest)).toHaveLength(4);
    expect(view).toEqual({ doneTodayCount: 0, nextItemCount: 4 });
  });
});
