import { weekEndsAt } from "../src/cycle-week";
import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { buildBudgetSheet } from "../src/budget-sheet";
import { createExceptionClaimer } from "../src/exceptions";
import { buildHistory } from "../src/history";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionReclassifier } from "../src/over-limit";
import { buildOverview } from "../src/overview";
import { createDueWeekCloses, createWeekClosedHandler } from "../src/overspend";
import { createApp, createSettingsReader } from "../src/index";
import { loadConfig } from "@my-wife/config";
import { createTransactionHandler } from "../src/transactions";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const ROUNDING = 1_000;
const HCM = "Asia/Ho_Chi_Minh";
const NEW_YORK = "America/New_York";
const FIRST_DAY = "2026-03-02";
/** Monday of week 2, 03:00 in Vietnam: still Sunday in UTC. */
const WEEK_2_EARLY = "2026-03-08T20:00:00.000Z";

const weekClosed = (index: number, firstDay: string) =>
  ({
    id: `wc-${index}`,
    type: "week.closed",
    occurredAt: `${firstDay}T00:00:00.000Z`,
    userId: "u1",
    schemaVersion: 1,
    payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: index },
  }) as unknown as EventEnvelope;

async function seeded(timeZone: string = HCM) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  let clock = new Date("2026-03-03T10:00:00.000Z");
  const now = () => clock;
  const setNow = (at: string) => void (clock = new Date(at));
  const published: EventEnvelope[] = [];
  const publish = (e: EventEnvelope) => void published.push(e);
  let zone = timeZone;
  const setZone = (next: string) => void (zone = next);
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
  gt.cycleLimitVnd = 400_000; // weekly 100,000
  const spend = createTransactionHandler({ store, now, newId, publish: () => undefined });
  let r = 0;
  const book = async (memo: string, amountVnd: number, at: string) => {
    r += 1;
    await spend({
      id: `ev-${r}`,
      type: "receipt.parsed",
      occurredAt: at,
      userId: "u1",
      schemaVersion: 1,
      payload: {
        receiptId: `r-${r}`,
        bankTransactionRef: `ref-${r}`,
        bankAccountHint: "MAIN",
        direction: "out",
        amountVnd,
        currency: "VND",
        counterparty: null,
        memo,
        occurredAt: at,
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  };
  const readSettings = async () => ({ "calendar.time_zone": zone });
  const handle = createWeekClosedHandler({ store, now, publish, readSettings });
  const close = (index: number, firstDay: string) => handle(weekClosed(index, firstDay));
  return {
    store,
    record,
    gt,
    book,
    close,
    newId,
    readSettings,
    now,
    setNow,
    setZone,
    published,
    publish,
  };
}

describe("a spend belongs to the week of its local date", () => {
  it.each<[string, string, string, number]>([
    ["Monday 03:00 in Vietnam", HCM, WEEK_2_EARLY, 2],
    ["Monday 00:00 in Vietnam", HCM, "2026-03-08T17:00:00.000Z", 2],
    ["Sunday 23:59 in Vietnam", HCM, "2026-03-08T16:59:59.999Z", 1],
    ["Sunday 23:00 in New York", NEW_YORK, "2026-03-09T03:00:00.000Z", 1],
    ["Monday 00:00 in New York", NEW_YORK, "2026-03-09T04:00:00.000Z", 2],
  ])("overview totals and rows: %s", async (_name, zone, at, week) => {
    const s = await seeded(zone);
    await s.book("GT", 30_000, at);
    // `now` in the middle of the expected week.
    const now = new Date(week === 1 ? "2026-03-04T12:00:00.000Z" : "2026-03-11T12:00:00.000Z");
    const data = buildOverview(s.record, now, ROUNDING, zone);
    expect(data.weekIndex).toBe(week);
    expect(data.weekSpentVnd).toBe(30_000);
    expect(data.categories.find((c) => c.category.id === s.gt.id)!.spentVnd).toBe(30_000);
    expect(data.transactions.map((t) => t.weekIndex)).toEqual([week]);
  });

  it("the current week starts at local midnight", async () => {
    const s = await seeded();
    await s.book("GT", 30_000, WEEK_2_EARLY);
    const data = buildOverview(s.record, new Date(WEEK_2_EARLY), ROUNDING, HCM);
    expect(data).toMatchObject({ weekIndex: 2, weekSpentVnd: 30_000 });
  });

  it("week close counts it in week 2, not in week 1", async () => {
    const s = await seeded();
    await s.book("GT", 150_000, WEEK_2_EARLY);
    await s.close(1, FIRST_DAY);
    expect(s.store.get("u1")!.overspends).toEqual([]);
    await s.close(2, "2026-03-09");
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: 2, excessVnd: 50_000 }]);
    expect(buildHistory(s.store.get("u1")!, ROUNDING, HCM).weeks).toMatchObject([
      { weekIndex: 2, spentVnd: 150_000 },
      { weekIndex: 1, spentVnd: 0 },
    ]);
  });

  it("a category correction recomputes the local week", async () => {
    const s = await seeded();
    const other = s.record.categories.find((c) => c.id !== s.gt.id && c.kind === "variable")!;
    await s.book(other.shortCode, 150_000, WEEK_2_EARLY);
    await s.close(1, FIRST_DAY);
    await s.close(2, "2026-03-09");
    const [txn] = s.store.get("u1")!.transactions;
    const reclassify = createTransactionReclassifier({
      store: s.store,
      now: () => new Date("2026-03-17T00:00:00.000Z"),
      readSettings: s.readSettings,
    });
    expect(await reclassify("u1", txn!.id, s.gt.id)).toBe("reclassified");
    // The excess moved category. No publisher here, so the removal stays owed as a record of 0.
    expect(s.store.get("u1")!.overspends).toMatchObject([
      { weekIndex: 2, categoryId: s.gt.id, excessVnd: 50_000 },
      { weekIndex: 2, categoryId: other.id, excessVnd: 0, announced: false },
    ]);
  });

  it("an exception claimed early on Monday is for the new week", async () => {
    const s = await seeded();
    const claim = createExceptionClaimer({
      store: s.store,
      now: () => new Date(WEEK_2_EARLY),
      newId: s.newId,
      readSettings: s.readSettings,
    });
    expect(await claim("u1", { categoryId: s.gt.id })).toMatchObject({ ok: true });
    expect(s.store.get("u1")!.exceptionClaims).toMatchObject([{ weekIndex: 2 }]);
  });

  it("the budget sheet shows the limit of the local week", async () => {
    const s = await seeded();
    s.record.limitAdjustments = [{ categoryId: s.gt.id, weekIndex: 2, deductionVnd: 10_000 }];
    const sheet = buildBudgetSheet(s.record, new Date(WEEK_2_EARLY), ROUNDING, "categories", HCM);
    const row = sheet.tabs.categories!.find((r) => r.entityId === s.gt.id)!;
    expect(row.cells.find((c) => c.field === "weeklyLimitVnd")!.value).toBe(90_000);
  });

  it("a written-off receivable is booked on the last local day of the closing week", async () => {
    const s = await seeded();
    s.record.debts = [
      {
        id: "d1",
        kind: "receivable",
        person: "An",
        amountVnd: 20_000,
        settledVnd: 0,
        dueAt: "2026-01-01T00:00:00.000Z",
        state: "open",
        fundingCategoryId: s.gt.id,
        openedAt: "2025-12-01T00:00:00.000Z",
        openedAnnounced: true,
      },
    ];
    await s.close(1, FIRST_DAY);
    const [txn] = s.store.get("u1")!.transactions;
    expect(txn).toMatchObject({ amountVnd: 20_000, occurredAt: "2026-03-08T16:59:59.999Z" });
    expect(buildHistory(s.store.get("u1")!, ROUNDING, HCM).weeks).toMatchObject([
      { weekIndex: 1, spentVnd: 20_000 },
    ]);
  });
});

describe("unknown expense around the end of a closing cycle", () => {
  const LAST_WEEK = new Date("2026-03-31T10:00:00.000Z");
  const anomaly = (cycleId: string, amountVnd: number, occurredAt: string) =>
    ({
      id: `a-${occurredAt}`,
      kind: "unknown_receipt",
      state: "open",
      cycleId,
      receiptId: `r-${occurredAt}`,
      receipt: {
        amountVnd,
        occurredAt,
        memo: "m",
        direction: "out",
        bankTransactionRef: `ref-${occurredAt}`,
        bankAccountHint: "MAIN",
      },
    }) as never;

  it.each<[string, string, number]>([
    ["on the last day, local 23:59", "2026-03-29T16:59:59.999Z", 40_000],
    ["the day after the last week, local 00:00", "2026-03-29T17:00:00.000Z", 0],
    ["two days after the last week", "2026-03-31T05:00:00.000Z", 0],
  ])("%s: the week total matches the week list", async (_name, at, weekSpentVnd) => {
    const s = await seeded();
    s.record.cycle.state = "closing";
    s.record.anomalies = [anomaly(s.record.cycle.id, 40_000, at)];
    const data = buildOverview(s.record, LAST_WEEK, ROUNDING, HCM);
    expect(data.weekIndex).toBe(4);
    expect(data.weekSpentVnd).toBe(weekSpentVnd);
    expect(data.cycleSpentVnd).toBe(40_000);
  });

  it("a booked row after the last week stays in the last week, total and rows", async () => {
    const s = await seeded();
    await s.book("GT", 30_000, "2026-03-31T05:00:00.000Z");
    s.record.cycle.state = "closing";
    const data = buildOverview(s.record, LAST_WEEK, ROUNDING, HCM);
    expect(data.weekSpentVnd).toBe(30_000);
    expect(data.transactions.map((t) => t.weekIndex)).toEqual([4]);
  });
});

// New York week 1 is 2026-03-02 (UTC-5) to 2026-03-08; DST starts on 03-08, so it ends at 04:00Z.
// `schedule` closes it at Monday 00:00 UTC, four hours earlier.
describe("a week close that arrives before the local week has ended", () => {
  const BOUNDARY = "2026-03-09T00:00:30.000Z";
  const LATE_SUNDAY = "2026-03-09T02:00:00.000Z";
  const LOCAL_END = "2026-03-09T04:00:00.000Z";
  const overspent = (published: EventEnvelope[]) =>
    published.filter((e) => e.type === "overspend.detected");

  async function deferred() {
    const s = await seeded(NEW_YORK);
    await s.book("GT", 90_000, "2026-03-04T15:00:00.000Z");
    s.setNow(BOUNDARY);
    await s.close(1, FIRST_DAY);
    return s;
  }

  it("is applied only when the week has ended, with the late spend in it", async () => {
    const s = await deferred();
    await s.book("GT", 60_000, LATE_SUNDAY);
    const run = createDueWeekCloses({
      store: s.store,
      now: s.now,
      publish: s.publish,
      readSettings: s.readSettings,
    });
    await run(new Date(Date.parse(LOCAL_END) - 1));
    expect(s.store.get("u1")!.closedWeeks).toEqual([]);
    expect(overspent(s.published)).toEqual([]);
    s.setNow(LOCAL_END);
    await run(new Date(LOCAL_END));
    await run(new Date(LOCAL_END));
    const record = s.store.get("u1")!;
    expect(record.overspends).toMatchObject([{ weekIndex: 1, excessVnd: 50_000 }]);
    expect(record.limitAdjustments).toEqual([
      { categoryId: s.gt.id, weekIndex: 2, deductionVnd: 50_000 },
    ]);
    expect(overspent(s.published)).toHaveLength(1);
  });

  it("an exception claim without a week is for the week still running locally", async () => {
    const s = await deferred();
    const claim = createExceptionClaimer({
      store: s.store,
      now: () => new Date(LATE_SUNDAY),
      newId: s.newId,
      readSettings: s.readSettings,
    });
    expect(await claim("u1", { categoryId: s.gt.id })).toMatchObject({ ok: true });
    expect(s.store.get("u1")!.exceptionClaims).toMatchObject([{ weekIndex: 1 }]);
  });

  it("is applied by the service's retry tick", async () => {
    const s = await seeded(NEW_YORK);
    await s.book("GT", 150_000, LATE_SUNDAY);
    const app = createApp(config, {
      store: s.store,
      now: s.now,
      publish: s.publish,
      readSettings: s.readSettings,
    });
    s.setNow(BOUNDARY);
    await app.onWeekClosed(weekClosed(1, FIRST_DAY));
    expect(s.store.get("u1")!.closedWeeks).toEqual([]);
    s.setNow(LOCAL_END);
    await app.runOwedEventRetry(new Date(LOCAL_END));
    expect(s.store.get("u1")!.overspends).toMatchObject([{ excessVnd: 50_000 }]);
    await app.close();
  });
});

describe("a time zone change does not move a closed week", () => {
  // Week 1 closes in Vietnam: it ends at 2026-03-08T17:00Z.
  const WEEK_2 = "2026-03-11T12:00:00.000Z";

  it.each<[string, string, string, number]>([
    ["westward: just after the stored end is week 2", NEW_YORK, "2026-03-08T18:00:00.000Z", 2],
    [
      "eastward: just before the stored end is week 1",
      "Pacific/Auckland",
      "2026-03-08T16:00:00.000Z",
      1,
    ],
  ])("%s", async (_name, zone, at, week) => {
    const s = await seeded(HCM);
    await s.book("GT", 150_000, at);
    s.setNow("2026-03-09T00:00:30.000Z");
    await s.close(1, FIRST_DAY);
    s.setZone(zone);
    const data = buildOverview(s.record, new Date(WEEK_2), ROUNDING, zone);
    expect(data.transactions.map((t) => t.weekIndex)).toEqual([week]);
    s.setNow("2026-03-16T12:00:00.000Z");
    await s.close(2, "2026-03-09");
    // Counted once: in one of the two weeks, never in both or neither.
    const weeks = buildHistory(s.store.get("u1")!, ROUNDING, zone).weeks;
    expect(weeks.map((w) => [w.weekIndex, w.spentVnd])).toEqual([
      [2, week === 2 ? 150_000 : 0],
      [1, week === 1 ? 150_000 : 0],
    ]);
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: week }]);
  });

  it("a deferred close keeps the closing instant it was given", async () => {
    const s = await seeded(NEW_YORK);
    await s.book("GT", 150_000, "2026-03-09T03:00:00.000Z");
    s.setNow("2026-03-09T00:00:30.000Z");
    await s.close(1, FIRST_DAY);
    s.setZone(HCM);
    s.setNow("2026-03-09T04:00:00.000Z");
    await createDueWeekCloses({
      store: s.store,
      now: s.now,
      publish: s.publish,
      readSettings: s.readSettings,
    })(s.now());
    expect(s.store.get("u1")!.overspends).toMatchObject([{ weekIndex: 1, excessVnd: 50_000 }]);
  });
});

describe("a time zone change keeps the closing instant of the running week", () => {
  // Week 1 runs in Vietnam and ends at 2026-03-08T17:00Z. The user moves to New York during it;
  // there the week would end at 2026-03-09T04:00Z.
  const OLD_END = "2026-03-08T17:00:00.000Z";
  const SWITCH = { fromZone: HCM, toZone: NEW_YORK, switchesAt: OLD_END };
  const settingsAfterChange = async () => ({
    "calendar.time_zone": NEW_YORK,
    "internal.time_zone_switch": SWITCH,
  });

  it("closes the week at the instant it already had", async () => {
    const s = await seeded(HCM);
    // Booked in the gap between the old and the new end: week 2 by the old zone.
    await s.book("GT", 150_000, "2026-03-08T20:00:00.000Z");
    s.setNow("2026-03-09T00:00:30.000Z");
    await createWeekClosedHandler({
      store: s.store,
      now: s.now,
      publish: s.publish,
      readSettings: settingsAfterChange as never,
    })(weekClosed(1, FIRST_DAY));
    expect(s.store.get("u1")!.closedWeeks).toMatchObject([{ weekIndex: 1, endsAt: OLD_END }]);
    expect(s.store.get("u1")!.overspends).toEqual([]);
  });

  it("keeps the instant when the close is handled after the switch-over", async () => {
    const s = await seeded(HCM);
    s.setNow("2026-03-09T05:00:00.000Z");
    await createWeekClosedHandler({
      store: s.store,
      now: s.now,
      publish: s.publish,
      readSettings: settingsAfterChange as never,
    })(weekClosed(1, FIRST_DAY));
    expect(s.store.get("u1")!.closedWeeks).toMatchObject([{ weekIndex: 1, endsAt: OLD_END }]);
  });

  it("the settings reader uses the old zone until the switch-over", async () => {
    const values = { "calendar.time_zone": NEW_YORK };
    const fetchFn = async (url: string) =>
      ({
        ok: true,
        json: async () =>
          url.endsWith("/settings")
            ? { ok: true, data: { values } }
            : { ok: true, data: { switch: { ...SWITCH, changedAt: "x", nextWeekClosesAt: "y" } } },
      }) as Response;
    const at = (iso: string) =>
      createSettingsReader({
        identityUrl: "http://id",
        fetchFn: fetchFn as never,
        now: () => new Date(iso),
      })("u1");
    expect(await at("2026-03-08T16:59:59.999Z")).toMatchObject({ "calendar.time_zone": HCM });
    expect(await at(OLD_END)).toMatchObject({ "calendar.time_zone": NEW_YORK });
  });
});

describe("a later time zone change keeps the closing instants of earlier switches", () => {
  // Week 1 closes in Vietnam at 2026-03-08T17:00Z. In week 2 the user moves on from New York to
  // Tokyo; week 2 still closes in New York.
  const FIRST_END = "2026-03-08T17:00:00.000Z";
  const SECOND_END = "2026-03-16T04:00:00.000Z";
  const TOKYO = "Asia/Tokyo";
  const record = {
    fromZone: NEW_YORK,
    toZone: TOKYO,
    switchesAt: SECOND_END,
    earlier: [{ fromZone: HCM, switchesAt: FIRST_END }],
  };
  const settings = async () => ({
    "calendar.time_zone": TOKYO,
    "internal.time_zone_switch": record,
  });

  it.each([
    ["the week closed at the first switch", "2026-03-08", FIRST_END],
    ["the week closed at the second switch", "2026-03-15", SECOND_END],
    ["a week before both switches", "2026-03-01", "2026-03-01T17:00:00.000Z"],
    ["a week after both switches", "2026-03-22", "2026-03-22T15:00:00.000Z"],
  ])("%s", async (_name, lastDay, end) => {
    expect(weekEndsAt(lastDay, TOKYO, await settings())).toBe(end);
  });

  it("closes a week that is still open at the instant it already had", async () => {
    const s = await seeded(HCM);
    await s.book("GT", 150_000, "2026-03-08T20:00:00.000Z");
    s.setNow("2026-03-10T00:00:00.000Z");
    await createWeekClosedHandler({
      store: s.store,
      now: s.now,
      publish: s.publish,
      readSettings: settings as never,
    })(weekClosed(1, FIRST_DAY));
    expect(s.store.get("u1")!.closedWeeks).toMatchObject([{ weekIndex: 1, endsAt: FIRST_END }]);
    expect(s.store.get("u1")!.overspends).toEqual([]);
  });

  it("the settings reader carries the earlier switches", async () => {
    const fetchFn = async (url: string) =>
      ({
        ok: true,
        json: async () =>
          url.endsWith("/settings")
            ? { ok: true, data: { values: { "calendar.time_zone": TOKYO } } }
            : { ok: true, data: { switch: record } },
      }) as Response;
    const values = await createSettingsReader({
      identityUrl: "http://id",
      fetchFn: fetchFn as never,
      now: () => new Date("2026-03-10T00:00:00.000Z"),
    })("u1");
    expect(weekEndsAt("2026-03-08", TOKYO, values)).toBe(FIRST_END);
  });
});
