import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { describe, expect, it } from "vitest";
import { cycleEndsAt } from "../src/cycle-close-job";
import { weekNumberIn, type TimeZoneSwitch } from "../src/cycle-week";
import { createExceptionClaimer } from "../src/exceptions";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";
import { createTransactionHandler } from "../src/transactions";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const HCM = "Asia/Ho_Chi_Minh";
const NEW_YORK = "America/New_York";
const TOKYO = "Asia/Tokyo";
const FIRST_DAY = "2026-03-02";
/** Week 1 closes in Vietnam; New York is still on Sunday for eleven more hours. */
const HCM_END = "2026-03-08T17:00:00.000Z";
/** Week 1 closes in New York (Sunday 8 March is its first summer time day). */
const NY_END = "2026-03-09T04:00:00.000Z";
/** Week 2 closes in New York. */
const NY_END_2 = "2026-03-16T04:00:00.000Z";

const westward: TimeZoneSwitch = { fromZone: HCM, toZone: NEW_YORK, switchesAt: HCM_END };
const eastward: TimeZoneSwitch = { fromZone: NEW_YORK, toZone: HCM, switchesAt: NY_END };
const twice: TimeZoneSwitch = {
  fromZone: NEW_YORK,
  toZone: TOKYO,
  switchesAt: NY_END_2,
  earlier: [{ fromZone: HCM, switchesAt: HCM_END }],
};

/** name, switch, zone in force after it, instant of the spend, week it belongs to */
const CASES: [string, TimeZoneSwitch, string, string, number][] = [
  ["westward, before the instant", westward, NEW_YORK, "2026-03-08T16:59:59.999Z", 1],
  ["westward, at the instant", westward, NEW_YORK, HCM_END, 2],
  ["westward, hours after the instant", westward, NEW_YORK, "2026-03-08T20:00:00.000Z", 2],
  ["eastward, before the instant", eastward, HCM, "2026-03-09T03:59:59.999Z", 1],
  ["eastward, at the instant", eastward, HCM, NY_END, 2],
  ["earlier switch, after its instant", twice, TOKYO, "2026-03-08T20:00:00.000Z", 2],
  ["latest switch, before its instant", twice, TOKYO, "2026-03-16T03:00:00.000Z", 2],
  ["latest switch, at its instant", twice, TOKYO, NY_END_2, 3],
];

describe("weekNumberIn follows the switch-overs for weeks with no stored end", () => {
  it.each(CASES)("%s", (_name, zoneSwitch, zone, at, week) => {
    const record = { cycle: { id: "c1", firstDay: FIRST_DAY }, zoneSwitch };
    expect(weekNumberIn(record, new Date(at), zone)).toBe(week);
  });
});

/** A running four-week cycle with 100,000 a week for one category and nothing closed. */
async function seeded(zoneSwitch: TimeZoneSwitch, zone: string) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  let clock = new Date("2026-03-03T10:00:00.000Z");
  const now = () => clock;
  const setNow = (at: string) => void (clock = new Date(at));
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now,
    newId,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: now().toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.cycle.state = "running";
  record.cycle.firstDay = FIRST_DAY;
  record.cycle.weeks = 4;
  delete record.plan;
  const gt = record.categories.find((c) => c.shortCode === "GT")!;
  for (const c of record.categories) c.cycleLimitVnd = 0;
  gt.cycleLimitVnd = 400_000;
  const readSettings = async () => ({
    "calendar.time_zone": zone,
    "internal.time_zone_switch": zoneSwitch,
  });
  const spend = createTransactionHandler({
    store,
    now,
    newId,
    publish: () => undefined,
    readSettings,
  });
  const book = async (amountVnd: number, at: string) => {
    const ref = newId();
    await spend({
      id: `ev-${ref}`,
      type: "receipt.parsed",
      occurredAt: at,
      userId: "u1",
      schemaVersion: 1,
      payload: {
        receiptId: `r-${ref}`,
        bankTransactionRef: ref,
        bankAccountHint: "MAIN",
        direction: "out",
        amountVnd,
        currency: "VND",
        counterparty: null,
        memo: "GT",
        occurredAt: at,
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  };
  return { store, record, gt, book, newId, now, setNow, readSettings };
}

describe("a week closed at a switch instant but not yet closed in budget", () => {
  const AFTER = "2026-03-08T20:00:00.000Z";

  async function served() {
    const s = await seeded(westward, NEW_YORK);
    await s.book(30_000, AFTER);
    s.setNow("2026-03-08T21:00:00.000Z");
    const app = createApp(config, { store: s.store, now: s.now, readSettings: s.readSettings });
    const get = async (url: string) =>
      (await app.inject({ method: "GET", url, headers: { "x-user-id": "u1" } })).json().data;
    return { s, app, get };
  }

  it("the overview counts the spend in the next week", async () => {
    const { app, get } = await served();
    const data = await get("/budget/overview");
    expect(data).toMatchObject({ weekIndex: 2, weekSpentVnd: 30_000 });
    expect(data.transactions.map((t: { weekIndex: number }) => t.weekIndex)).toEqual([2]);
    await app.close();
  });

  it("the budget sheet shows the next week as the running one", async () => {
    const { app, get } = await served();
    const data = await get("/budget/sheet?tab=categories");
    expect(data.tabs.cycle?.weekIndex ?? data.cycle.weekIndex).toBe(2);
    await app.close();
  });

  it("an exception claimed after the instant is for the next week", async () => {
    const s = await seeded(westward, NEW_YORK);
    s.setNow(AFTER);
    await createExceptionClaimer(s)("u1", { categoryId: s.gt.id });
    expect(s.store.get("u1")!.exceptionClaims).toMatchObject([{ weekIndex: 2 }]);
  });

  it("closing the next week counts the spend, though the week before was never closed", async () => {
    const s = await seeded(westward, NEW_YORK);
    await s.book(150_000, AFTER);
    s.setNow("2026-03-16T12:00:00.000Z");
    await createWeekClosedHandler({
      store: s.store,
      now: s.now,
      publish: () => undefined,
      readSettings: s.readSettings,
    })({
      id: "wc-2",
      type: "week.closed",
      occurredAt: "2026-03-16T12:00:00.000Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: "w2", firstDay: "2026-03-09", weekIndexInCycle: 2 },
    } as unknown as EventEnvelope);
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: 2, excessVnd: 50_000 }]);
  });

  it("a late purchase recomputes the next week when that one closed first", async () => {
    const s = await seeded(westward, NEW_YORK);
    s.setNow("2026-03-16T12:00:00.000Z");
    await createWeekClosedHandler({
      store: s.store,
      now: s.now,
      publish: () => undefined,
      readSettings: s.readSettings,
    })({
      id: "wc-2",
      type: "week.closed",
      occurredAt: "2026-03-16T12:00:00.000Z",
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: "w2", firstDay: "2026-03-09", weekIndexInCycle: 2 },
    } as unknown as EventEnvelope);
    expect(s.store.get("u1")!.overspends).toEqual([]);
    await s.book(150_000, AFTER);
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: 2, excessVnd: 50_000 }]);
  });
});

describe("the cycle ends at the instant its last week already had", () => {
  // The last day of the four-week cycle is Sunday 29 March.
  it.each<[string, TimeZoneSwitch, string, string]>([
    [
      // The old end has passed; the UTC boundary of `schedule` is the later of the two.
      "westward",
      { fromZone: HCM, toZone: NEW_YORK, switchesAt: "2026-03-29T17:00:00.000Z" },
      NEW_YORK,
      "2026-03-30T00:00:00.000Z",
    ],
    [
      "eastward",
      { fromZone: NEW_YORK, toZone: HCM, switchesAt: "2026-03-30T04:00:00.000Z" },
      HCM,
      "2026-03-30T04:00:00.000Z",
    ],
  ])("%s", (_name, zoneSwitch, zone, end) => {
    const record = { cycle: { id: "c1", firstDay: FIRST_DAY, weeks: 4 }, closedWeeks: [] };
    const settings = { "internal.time_zone_switch": zoneSwitch };
    expect(cycleEndsAt(record as never, zone, settings).toISOString()).toBe(end);
  });
});
