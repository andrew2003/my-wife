/** The demo calendar as main.ts wires it (MW-574, #1381), with the services mounted. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import {
  CalendarReconciliationResponseSchema,
  CalendarStatusResponseSchema,
  SyncCalendarNowResponseSchema,
} from "@my-wife/contracts";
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
import {
  createDemoCalendar,
  InMemoryAppleCredentialStore,
  InMemoryChosenProviders,
  InMemoryLinkStore,
  seedDemoCalendar,
} from "@my-wife/sync";
import { seedDemoData } from "../src/demo-data";
import { createDemoWorld, DEMO_USER_ID, resetDemoState } from "../src/demo-state";
import { DEMO_GOOGLE_ACCOUNT, demoGoogleAccount } from "../src/offline-calendar";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { "x-user-id": DEMO_USER_ID };

describe("demo calendar in the dev runner", () => {
  let runner: Runner;
  const timers = vi.spyOn(globalThis, "setInterval");

  beforeAll(async () => {
    const store = createMemoryStore();
    await resetDemoState({ store, world: createDemoWorld(), now: NOW });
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
    const apple = new InMemoryAppleCredentialStore(config.sessionSecret);
    const chosenProviders = new InMemoryChosenProviders();
    const calendar = createDemoCalendar({
      links,
      apple,
      chosenStore: chosenProviders,
      googleAccount: DEMO_GOOGLE_ACCOUNT,
      services: {
        identityUrl: () => runner.urls.identity,
        scheduleUrl: () => runner.urls.schedule,
      },
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      identity: { store },
      sync: { links, coordinator: calendar, chosenProviders, apple, now: () => NOW },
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
    await seedDemoCalendar({ links, coordinator: calendar, userId: DEMO_USER_ID, now: NOW });
  });

  afterAll(async () => {
    timers.mockRestore();
    await runner?.stop();
  });

  const view = async () => {
    const res = await fetch(`${runner.urls.sync}/sync/calendar/reconciliation`, { headers });
    const body = CalendarReconciliationResponseSchema.parse(await res.json());
    if (!body.ok || !body.data) throw new Error("no reconciliation");
    return body.data;
  };

  it("mirrors the demo timetable, with reminders off", async () => {
    const table = await view();
    expect(table.web.blocks).toBeGreaterThan(0);
    expect(table.web.reminders).toBeNull();
    expect(table.providers.google).toMatchObject({ repaired: 0, inSync: true });
  });

  it("syncs now on the demo clock", async () => {
    const res = await fetch(`${runner.urls.sync}/sync/calendar/now`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ provider: "google" }),
    });
    const body = SyncCalendarNowResponseSchema.parse(await res.json());
    expect(body.ok && body.data.results).toEqual([
      { provider: "google", ok: true, at: NOW.toISOString() },
    ]);
    const status = CalendarStatusResponseSchema.parse(
      await (await fetch(`${runner.urls.sync}/sync/calendar/status`, { headers })).json(),
    );
    expect(status.ok && status.data.google).toMatchObject({
      lastSyncedAt: NOW.toISOString(),
      accountLabel: DEMO_GOOGLE_ACCOUNT,
    });
  });

  it("runs no calendar timer", () => {
    expect(timers).not.toHaveBeenCalled();
  });
});

describe("the made-up Google account", () => {
  it("is shown only without a real Google OAuth client", () => {
    expect(demoGoogleAccount({ WEB_URL: "http://localhost:3000" })).toBe("demo@example.test");
    expect(
      demoGoogleAccount({
        WEB_URL: "http://localhost:3000",
        GOOGLE_CLIENT_ID: "id",
        GOOGLE_CLIENT_SECRET: "secret",
      }),
    ).toBeUndefined();
  });
});
