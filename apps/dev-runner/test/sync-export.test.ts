import { afterEach, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { LastSheetExportResponseSchema, SheetExportResponseSchema } from "@my-wife/contracts";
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
import { createFakeSheetsClient, InMemoryLinkStore, seedDemoSheetsLink } from "@my-wife/sync";
import { seedDemoData } from "../src/demo-data";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-11-28T02:35:00Z");
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

async function demoRunner() {
  const planStore = createMemoryPlanStore();
  const stores: ScheduleDemoStores = {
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
    schedule: stores,
  });
  const links = new InMemoryLinkStore();
  await seedDemoSheetsLink({ links, userId: DEMO_USER_ID });
  const sheets = createFakeSheetsClient();
  runner = await startAll(config, {
    ephemeralPorts: true,
    schedule: {
      planStore,
      sessionStore: stores.sessions,
      wakeStore: stores.wake,
      routineStore: stores.routines,
      ledgerStore: stores.ledger,
      timetableRows: stores.timetableRows,
      now: () => NOW,
    },
    sync: { links, sheets, now: () => NOW },
  });
  return { url: `${runner.urls.sync}/sync/export`, sheets };
}

const post = (url: string, user: string) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-user-id": user },
    body: JSON.stringify({ kind: "timetable" }),
  });

describe("timetable export in the dev runner", () => {
  it("exports the demo timetable to the fake client and reads it back", async () => {
    const { url, sheets } = await demoRunner();
    const first = SheetExportResponseSchema.parse(await (await post(url, DEMO_USER_ID)).json());
    const second = SheetExportResponseSchema.parse(await (await post(url, DEMO_USER_ID)).json());
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    const [sheet, ...others] = sheets.spreadsheets();
    expect(others).toEqual([]);
    const [today, week, review] = [...sheet!.tabs.values()];
    expect(today!.map((r) => r[3])).toContain("Deep work block");
    expect(week!.length).toBeGreaterThan(today!.length);
    expect(review!.length).toBeGreaterThan(5);
    const last = await fetch(`${url}?kind=timetable`, { headers: { "x-user-id": DEMO_USER_ID } });
    expect(LastSheetExportResponseSchema.parse(await last.json())).toEqual(first);
  });

  it("refuses a user without a linked account", async () => {
    const { url, sheets } = await demoRunner();
    expect((await post(url, "someone-else")).status).toBe(409);
    expect(sheets.spreadsheets()).toEqual([]);
  });
});
