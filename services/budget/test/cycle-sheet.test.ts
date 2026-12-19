import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BudgetSheetResponseSchema,
  CycleWriteRequestSchema,
  CycleWriteResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { applyCycleWrite, buildCycleSection, type CycleWriteResult } from "../src/cycle-sheet";
import type { CyclePlan } from "../src/cycle-plan";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const headers = { "x-user-id": "u1" };

const plan = (
  weekSplit: CyclePlan["weekSplit"],
  weekLimitsVnd: number[],
  totalVnd = weekLimitsVnd.reduce((a, b) => a + b, 0),
): CyclePlan => ({ totalVnd, weekSplit, weekLimitsVnd });
const ok = (r: CycleWriteResult) => {
  if (!r.ok) throw new Error(`expected ok, got ${r.error}`);
  return r;
};

describe("applyCycleWrite: total", () => {
  const rows: [string, CyclePlan, number, number[], number][] = [
    // name, before, new total, expected limits, rounding
    [
      "even: recomputed, remainder in the last week",
      plan("even", [2_500_000, 2_500_000, 2_500_000, 2_500_000]),
      10_000_001,
      [2_500_000, 2_500_000, 2_500_000, 2_500_001],
      1000,
    ],
    [
      "even: rounded down, remainder last",
      plan("even", [0, 0, 0, 0], 0),
      10_000_000,
      [2_500_000, 2_500_000, 2_500_000, 2_500_000],
      1000,
    ],
    [
      "even: uneven total",
      plan("even", [0, 0, 0, 0], 0),
      9_999_000,
      [2_499_000, 2_499_000, 2_499_000, 2_502_000],
      1000,
    ],
    [
      "manual: lowered total trims from the last week",
      plan("manual", [4_000_000, 3_000_000, 2_000_000, 1_000_000]),
      8_000_000,
      [4_000_000, 3_000_000, 1_000_000, 0],
      1000,
    ],
    [
      "manual: raised total leaves the rest unsplit",
      plan("manual", [1_000_000, 1_000_000, 1_000_000, 1_000_000]),
      5_000_000,
      [1_000_000, 1_000_000, 1_000_000, 1_000_000],
      1000,
    ],
  ];
  it.each(rows)("%s", (_n, before, total, expected, rounding) => {
    const r = ok(applyCycleWrite(before, rounding, { field: "totalVnd", value: total }));
    expect(r.plan.totalVnd).toBe(total);
    expect(r.plan.weekLimitsVnd).toEqual(expected);
    expect(r.stored).toBe(total);
    expect(r.capped).toBe(false);
  });
});

describe("applyCycleWrite: week split", () => {
  it("even recomputes the limits from the total", () => {
    const r = ok(
      applyCycleWrite(plan("manual", [9_000_000, 1_000_000, 0, 0]), 1000, {
        field: "weekSplit",
        value: "even",
      }),
    );
    expect(r.plan).toEqual(plan("even", [2_500_000, 2_500_000, 2_500_000, 2_500_000]));
    expect(r.stored).toBe("even");
  });
  it("manual keeps the current limits", () => {
    const r = ok(
      applyCycleWrite(plan("even", [2_500_000, 2_500_000, 2_500_000, 2_500_000]), 1000, {
        field: "weekSplit",
        value: "manual",
      }),
    );
    expect(r.plan.weekSplit).toBe("manual");
    expect(r.plan.weekLimitsVnd).toEqual([2_500_000, 2_500_000, 2_500_000, 2_500_000]);
  });
});

describe("applyCycleWrite: week limit cap", () => {
  const before = plan("manual", [3_000_000, 0, 0, 0], 10_000_000);
  const rows: [string, number, number, number, boolean][] = [
    // name, week index, entered, stored, capped
    ["within what is left", 2, 4_000_000, 4_000_000, false],
    ["exactly what is left", 2, 7_000_000, 7_000_000, false],
    ["over what is left is capped", 2, 8_000_000, 7_000_000, true],
    ["first week may take the whole total", 1, 10_000_000, 10_000_000, false],
    ["first week over the total is capped", 1, 12_000_000, 10_000_000, true],
    ["zero is allowed", 3, 0, 0, false],
  ];
  it.each<[string, number[], number, number, number, boolean]>([
    // name, limits before, week index, entered, stored, capped
    ["later weeks count", [0, 2_000_000, 3_000_000, 1_000_000], 1, 9_000_000, 4_000_000, true],
    [
      "both sides count",
      [2_500_000, 2_500_000, 2_500_000, 2_500_000],
      2,
      3_000_000,
      2_500_000,
      true,
    ],
    ["lowering a middle week", [2_500_000, 2_500_000, 2_500_000, 2_500_000], 2, 0, 0, false],
  ])("%s", (_n, limits, weekIndex, entered, stored, capped) => {
    const r = ok(
      applyCycleWrite(plan("manual", limits, 10_000_000), 1000, {
        field: "weekLimitVnd",
        weekIndex,
        value: entered,
      }),
    );
    const expected = [...limits];
    expected[weekIndex - 1] = stored;
    expect(r.plan.weekLimitsVnd).toEqual(expected);
    expect(r).toMatchObject({ stored, capped, requested: entered });
  });
  it.each(rows)("%s", (_n, weekIndex, entered, stored, capped) => {
    const r = ok(
      applyCycleWrite(before, 1000, { field: "weekLimitVnd", weekIndex, value: entered }),
    );
    expect(r.stored).toBe(stored);
    expect(r.capped).toBe(capped);
    expect(r.requested).toBe(entered);
    expect(r.plan.weekLimitsVnd[weekIndex - 1]).toBe(stored);
    expect(r.plan.totalVnd).toBe(10_000_000);
  });
  it("refuses a week limit in even mode", () => {
    const r = applyCycleWrite(plan("even", [1, 1, 1, 1]), 1000, {
      field: "weekLimitVnd",
      weekIndex: 1,
      value: 1,
    });
    expect(r).toEqual({ ok: false, error: "budget.week_split_not_manual" });
  });
  it("refuses a week outside the cycle", () => {
    const r = applyCycleWrite(before, 1000, { field: "weekLimitVnd", weekIndex: 5, value: 1 });
    expect(r).toEqual({ ok: false, error: "budget.week_not_found" });
  });
});

describe("applyCycleWrite: move the rest", () => {
  it("adds what is left of the total to the chosen week", () => {
    const r = ok(
      applyCycleWrite(plan("manual", [2_000_000, 2_000_000, 2_000_000, 0], 10_000_000), 1000, {
        field: "moveRest",
        weekIndex: 4,
      }),
    );
    expect(r.plan.weekLimitsVnd).toEqual([2_000_000, 2_000_000, 2_000_000, 4_000_000]);
    expect(r.stored).toBe(4_000_000);
    expect(r.capped).toBe(false);
  });
  it("does nothing when nothing is left", () => {
    const before = plan("manual", [5_000_000, 5_000_000, 0, 0]);
    const r = ok(applyCycleWrite(before, 1000, { field: "moveRest", weekIndex: 3 }));
    expect(r.plan).toEqual(before);
    expect(r.stored).toBe(0);
  });
  it("is refused in even mode", () => {
    const r = applyCycleWrite(plan("even", [1, 1, 1, 1]), 1000, {
      field: "moveRest",
      weekIndex: 1,
    });
    expect(r).toEqual({ ok: false, error: "budget.week_split_not_manual" });
  });
});

async function onboarded(
  sequence?: (r: Awaited<ReturnType<MemorySampleBudgetStore["find"]>>) => void,
) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  sequence?.(await store.find("u1"));
  return store;
}

describe("buildCycleSection", () => {
  it("returns plan, dates, weeks and the running week index", async () => {
    const store = await onboarded((r) => {
      r!.cycle.state = "running";
    });
    const record = (await store.find("u1"))!;
    const section = buildCycleSection(record, NOW, 1000);
    expect(section.weeks).toBe(record.cycle.weeks);
    expect(section.weekIndex).toBe(1);
    expect(section.totalVnd).toBe(record.plan!.totalVnd);
    expect(section.weekLimitsVnd).toEqual(record.plan!.weekLimitsVnd);
    const last = new Date(
      Date.parse(`${record.cycle.firstDay}T00:00:00Z`) + (7 * section.weeks - 1) * 86_400_000,
    );
    expect(section.lastDay).toBe(last.toISOString().slice(0, 10));
  });
  it("has no week index while the cycle is not running", async () => {
    const record = (await (await onboarded()).find("u1"))!;
    expect(buildCycleSection(record, NOW, 1000).weekIndex).toBeNull();
  });
  it("derives an even plan for an older record without one", async () => {
    const store = await onboarded((r) => {
      delete r!.plan;
    });
    const record = (await store.find("u1"))!;
    const section = buildCycleSection(record, NOW, 1000);
    const sum = record.categories.reduce((a, c) => a + c.cycleLimitVnd, 0);
    expect(section.totalVnd).toBe(sum);
    expect(section.weekSplit).toBe("even");
    expect(section.weekLimitsVnd.reduce((a, b) => a + b, 0)).toBe(sum);
  });
});

describe("routes", () => {
  const write = (app: Awaited<ReturnType<typeof createApp>>, body: unknown) =>
    app.inject({ method: "POST", url: "/budget/sheet/cycle", headers, payload: body as object });

  it("GET /budget/sheet matches the contract and carries the cycle section", async () => {
    const store = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/budget/sheet", headers });
    const parsed = BudgetSheetResponseSchema.safeParse(res.json());
    expect(res.json().data.cycle.weekLimitsVnd.length).toBe(res.json().data.cycle.weeks);
    expect(res.json().data.cycle.weekSplit).toBe("even");
    expect(parsed.success || JSON.stringify(parsed.error)).toBe(true);
  });

  it("requires the user id and a valid body", async () => {
    const store = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    const anon = await app.inject({ method: "POST", url: "/budget/sheet/cycle", payload: {} });
    expect(anon.statusCode).toBe(401);
    expect((await write(app, { field: "nope" })).statusCode).toBe(400);
    expect((await write(app, { field: "totalVnd", value: 1.5 })).statusCode).toBe(400);
    expect((await write(app, { field: "totalVnd", value: -1 })).statusCode).toBe(400);
  });

  it("caps a manual week limit, stores it, audits it and says so", async () => {
    const store = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    expect((await write(app, { field: "weekSplit", value: "manual" })).statusCode).toBe(200);
    const record = (await store.find("u1"))!;
    const total = record.plan!.totalVnd;
    // Every other week counts against the cap (#1325), so free the later weeks first.
    for (let weekIndex = 2; weekIndex <= record.cycle.weeks; weekIndex++) {
      await write(app, { field: "weekLimitVnd", weekIndex, value: 0 });
    }
    await write(app, { field: "weekLimitVnd", weekIndex: 1, value: total - 1000 });
    const res = await write(app, { field: "weekLimitVnd", weekIndex: 2, value: total });
    expect(res.statusCode).toBe(200);
    const body = CycleWriteResponseSchema.parse(res.json());
    expect(body.ok && body.data).toMatchObject({ stored: 1000, capped: true, requested: total });
    const after = (await store.find("u1"))!;
    expect(after.plan!.weekLimitsVnd.slice(0, 2)).toEqual([total - 1000, 1000]);
    expect(after.audit.at(-1)).toMatchObject({ action: "cycle_plan_edited", userId: "u1" });
  });

  it("refuses a write while the cycle runs, and a malformed contract body parses", async () => {
    expect(CycleWriteRequestSchema.safeParse({ field: "moveRest", weekIndex: 2 }).success).toBe(
      true,
    );
    const store = await onboarded((r) => {
      r!.cycle.state = "running";
    });
    const before = JSON.stringify((await store.find("u1"))!.plan);
    const app = await createApp(config, { store, now: () => NOW });
    const res = await write(app, { field: "totalVnd", value: 5_000_000 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("budget.plan_locked");
    expect(JSON.stringify((await store.find("u1"))!.plan)).toBe(before);
  });

  it("refuses a write for a closed cycle and answers 404 without a cycle", async () => {
    const store = await onboarded((r) => {
      r!.cycle.state = "closed";
    });
    const app = await createApp(config, { store, now: () => NOW });
    expect((await write(app, { field: "totalVnd", value: 1 })).statusCode).toBe(409);
    const empty = await createApp(config);
    expect((await write(empty, { field: "totalVnd", value: 1 })).statusCode).toBe(404);
  });

  it("uses the rounding setting for an even split", async () => {
    const store = await onboarded();
    const app = await createApp(config, {
      store,
      now: () => NOW,
      readSettings: async () => ({ "budget.weekly_limit_rounding_vnd": 100_000 }),
    });
    const res = await write(app, { field: "totalVnd", value: 10_050_000 });
    const record = (await store.find("u1"))!;
    expect(res.statusCode).toBe(200);
    const weeks = record.cycle.weeks;
    const limits = record.plan!.weekLimitsVnd;
    expect(limits.reduce((a, b) => a + b, 0)).toBe(10_050_000);
    expect(limits.slice(0, weeks - 1).every((l) => l % 100_000 === 0)).toBe(true);
  });
});
