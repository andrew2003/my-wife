/**
 * MW-644 (#1497): a week that overlaps a special-mode period is neutral in the budget history, so
 * it is not counted as a clean week. Nothing else about the week changes.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { withZoneSwitch } from "../src/cycle-week";
import { openBudgetStore } from "../src/drizzle-ledger";
import { buildHistory, buildHistoryExport } from "../src/history";
import { MemorySampleBudgetStore, type SampleBudgetRecord } from "../src/onboarding";
import { createWeekClosedHandler } from "../src/overspend";
import { createOnboardingHandler } from "../src/onboarding";
import type { SpecialPeriod } from "../src/special-periods";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const CLOSE = new Date("2026-03-30T00:00:01Z");
const ZONE = "Asia/Ho_Chi_Minh"; // UTC+7: local 2026-03-02 starts at 2026-03-01T17:00Z

/** A closed two-week cycle: week 1 is 2026-03-02..08, week 2 is 2026-03-09..15. */
async function seeded(userId = "u1", store = new MemorySampleBudgetStore()) {
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `${userId}-id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get(userId)!;
  record.cycle.state = "running";
  record.cycle.firstDay = "2026-03-02";
  record.cycle.weeks = 4;
  const close = createWeekClosedHandler({
    store,
    now: () => CLOSE,
    publish: () => undefined,
    readSettings: async () => ({}),
  });
  for (const [index, firstDay] of [
    [1, "2026-03-02"],
    [2, "2026-03-09"],
  ] as const) {
    await close({
      id: `wc-${userId}-${index}`,
      type: "week.closed",
      occurredAt: CLOSE.toISOString(),
      userId,
      schemaVersion: 1,
      payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: index },
    } as unknown as EventEnvelope);
  }
  record.cycle.state = "closed";
  return { store, record };
}

const period = (from: string, to: string, id = "p1"): SpecialPeriod => ({ id, from, to });
/** Whole local days in `ZONE`, as `schedule` announces them. */
const days = (fromDay: string, endDay: string) =>
  period(
    new Date(`${fromDay}T00:00:00+07:00`).toISOString(),
    new Date(`${endDay}T00:00:00+07:00`).toISOString(),
  );

describe("a week that overlaps a special-mode period is not a clean week", () => {
  let record: SampleBudgetRecord;

  it.each<[string, SpecialPeriod[], number]>([
    ["no period", [], 2],
    ["one day inside week 1", [days("2026-03-04", "2026-03-05")], 1],
    ["the last local day of week 1", [days("2026-03-08", "2026-03-09")], 1],
    ["the first local day of week 2", [days("2026-03-09", "2026-03-10")], 1],
    ["across both weeks", [days("2026-03-08", "2026-03-10")], 0],
    ["ends where week 1 starts", [days("2026-02-27", "2026-03-02")], 2],
    ["starts where week 2 ends", [days("2026-03-16", "2026-03-18")], 2],
    [
      "two periods in the same week",
      [days("2026-03-03", "2026-03-04"), days("2026-03-05", "2026-03-06")],
      1,
    ],
  ])("%s", async (_name, specialPeriods, cleanWeeks) => {
    record = (await seeded()).record;
    const { cycles } = buildHistory(record, 1000, ZONE, { specialPeriods });
    expect(cycles[0]).toMatchObject({ weeksClosed: 2, cleanWeeks });
  });

  it.each<[string, SpecialPeriod[], boolean[]]>([
    ["no period", [], [false, false]],
    ["a day in week 1", [days("2026-03-04", "2026-03-05")], [true, false]],
    ["a day in week 2", [days("2026-03-09", "2026-03-10")], [false, true]],
    ["a period across both weeks", [days("2026-03-08", "2026-03-10")], [true, true]],
    ["a period that only touches the edges", [days("2026-03-16", "2026-03-18")], [false, false]],
  ])("says which week is neutral: %s", async (_name, specialPeriods, neutral) => {
    record = (await seeded()).record;
    const byWeek = (weeks: { weekIndex: number; neutral?: boolean }[]) =>
      [...weeks].sort((a, b) => a.weekIndex - b.weekIndex).map((w) => w.neutral);
    expect(byWeek(buildHistory(record, 1000, ZONE, { specialPeriods }).weeks)).toEqual(neutral);
    expect(byWeek(buildHistoryExport(record, 1000, ZONE, { specialPeriods }).weeks)).toEqual(
      neutral,
    );
    // Also while the cycle runs, when the weeks are listed without a cycle row.
    record.cycle.state = "running";
    expect(byWeek(buildHistory(record, 1000, ZONE, { specialPeriods }).weeks)).toEqual(neutral);
  });

  it("changes no other figure, and a faulted special week is not clean either", async () => {
    record = (await seeded()).record;
    const weekFaults = new Map([["2026-03-02", { points: 3, penaltyVnd: 10_000 }]]);
    const plain = buildHistory(record, 1000, ZONE, { weekFaults });
    const special = buildHistory(record, 1000, ZONE, {
      weekFaults,
      specialPeriods: [days("2026-03-04", "2026-03-05")],
    });
    expect(special.cycles).toEqual(plain.cycles);
    expect(special.weeks).toEqual(
      plain.weeks.map((w) => ({ ...w, neutral: w.firstDay === "2026-03-02" })),
    );
    expect(special.cycles[0]).toMatchObject({
      cleanWeeks: 1,
      faultPoints: 3,
      faultPenaltyVnd: 10_000,
    });
  });

  it("applies to the export too", async () => {
    record = (await seeded()).record;
    const { cycles } = buildHistoryExport(record, 1000, ZONE, {
      specialPeriods: [days("2026-03-04", "2026-03-05")],
    });
    expect(cycles[0]!.cleanWeeks).toBe(1);
  });
});

// The user moved after the sick day: the closed weeks keep the boundaries they had.
describe("after a time zone change", () => {
  const AWAY = "America/Los_Angeles";
  const zoneSwitch = { fromZone: ZONE, toZone: AWAY, switchesAt: "2026-03-15T17:00:00.000Z" };
  const withoutStoredEnds = (r: SampleBudgetRecord): SampleBudgetRecord => ({
    ...r,
    closedWeeks: r.closedWeeks.map(({ endsAt: _endsAt, ...w }) => w),
  });

  it.each<[string, (r: SampleBudgetRecord) => SampleBudgetRecord]>([
    ["stored week ends and the switch", (r) => withZoneSwitch(r, zoneSwitch)],
    ["stored week ends only", (r) => r],
    ["the switch only", (r) => withZoneSwitch(withoutStoredEnds(r), zoneSwitch)],
  ])("a sick Monday does not reach the week before, with %s", async (_name, view) => {
    const { record } = await seeded();
    const sickMonday = days("2026-03-09", "2026-03-10");
    const { cycles } = buildHistory(view(record), 1000, AWAY, { specialPeriods: [sickMonday] });
    expect(cycles[0]!.cleanWeeks).toBe(1);
    // It is week 2 that is neutral: without week 2 closed, week 1 is still clean.
    const first = { ...record, closedWeeks: record.closedWeeks.filter((w) => w.weekIndex === 1) };
    expect(
      buildHistory(view(first), 1000, AWAY, { specialPeriods: [sickMonday] }).cycles[0]!.cleanWeeks,
    ).toBe(1);
  });

  it("a sick last Sunday stays in its week", async () => {
    const { record } = await seeded();
    const first = { ...record, closedWeeks: record.closedWeeks.filter((w) => w.weekIndex === 1) };
    const { cycles } = buildHistory(withZoneSwitch(first, zoneSwitch), 1000, AWAY, {
      specialPeriods: [days("2026-03-08", "2026-03-09")],
    });
    expect(cycles[0]!.cleanWeeks).toBe(0);
  });
});

const started = (userId: string, p: SpecialPeriod) =>
  ({
    id: `special-mode-started-${p.id}`,
    type: "special_mode.started",
    occurredAt: NOW.toISOString(),
    userId,
    schemaVersion: 1,
    payload: { periodId: p.id, kind: "sick", from: p.from, to: p.to, retroactive: true },
  }) as unknown as EventEnvelope;

describe("special_mode.started", () => {
  it("makes the history neutral for that user only, also when delivered twice", async () => {
    const { store } = await seeded("u1");
    await seeded("u2", store);
    const app = createApp(config, { store, now: () => CLOSE });
    await app.ready();
    const event = started("u1", days("2026-03-04", "2026-03-05"));
    await app.onSpecialModeStarted(event);
    await app.onSpecialModeStarted(event);
    const clean = async (userId: string) =>
      (
        await app.inject({
          method: "GET",
          url: "/budget/history/cycles",
          headers: { "x-user-id": userId },
        })
      ).json().data.items[0].cleanWeeks;
    expect(await clean("u1")).toBe(1);
    expect(await clean("u2")).toBe(2);
    const neutral = async (userId: string) =>
      (
        await app.inject({
          method: "GET",
          url: "/budget/history/weeks",
          headers: { "x-user-id": userId },
        })
      )
        .json()
        .data.items.map((w: { neutral: boolean }) => w.neutral);
    // Newest week first.
    expect(await neutral("u1")).toEqual([false, true]);
    expect(await neutral("u2")).toEqual([false, false]);
    await app.close();
  });
});

const url = process.env.DATABASE_URL;

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("special-mode periods across a restart (PostgreSQL)", () => {
  it("keeps them once per id and hides other users' rows", async () => {
    const admin = createDb(url!);
    const first = await openBudgetStore(url!);
    await admin.db.execute(sql`DELETE FROM budget.special_period WHERE user_id LIKE 'pgsm-%'`);
    const p = days("2026-03-04", "2026-03-05");
    await first.specialPeriods.save("pgsm-1", p);
    await first.specialPeriods.save("pgsm-1", p);
    await first.close();

    const second = await openBudgetStore(url!);
    expect(await second.specialPeriods.list("pgsm-1")).toEqual([p]);
    expect(await second.specialPeriods.list("pgsm-2")).toEqual([]);
    await second.close();
    await admin.close();
  });
});
