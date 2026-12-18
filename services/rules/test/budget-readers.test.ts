import { describe, expect, it } from "vitest";
import { createBudgetReaders } from "../src/budget-readers";

const CYCLE = "cycle-1";

type Cat = { id: string; shortCode: string; priority: string; wantOrder: number | null };
const category = (c: Cat, remainingVnd: number) => ({ category: c, remainingVnd });
const overview = (over: Record<string, unknown> = {}) => ({
  ok: true,
  data: {
    cycle: { id: CYCLE, sequence: 3 },
    weekIndex: 2,
    bankAccounts: [
      { id: "a1", code: "PEN", kind: "penalty_savings", accountNumberMasked: "******4321" },
      { id: "a2", code: "MAIN", kind: "spending", accountNumberMasked: "******9876" },
    ],
    categories: [
      category({ id: "c-food", shortCode: "an", priority: "need", wantOrder: null }, 500),
      category({ id: "c-fun", shortCode: "vui", priority: "want", wantOrder: 2 }, 300_000),
      category({ id: "c-gadget", shortCode: "dt", priority: "want", wantOrder: 1 }, 120_000),
      category({ id: "c-over", shortCode: "xx", priority: "want", wantOrder: 3 }, -50_000),
    ],
    ...over,
  },
});

function readers(body: unknown, status = 200) {
  const calls: { url: string; user: string | undefined }[] = [];
  const fetchFn = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, user: init?.headers?.["x-user-id"] });
    return new Response(JSON.stringify(body), { status });
  }) as never;
  return { calls, ...createBudgetReaders({ budgetUrl: () => "http://budget:4002", fetchFn }) };
}

describe("resolveTransferCode", () => {
  it.each([
    // sequence, week, short code, expected
    [3, 2, "an", "MW-PH-C03W2-AN"],
    [12, 4, "vui", "MW-PH-C12W4-VUI"],
  ])("cycle %i week %i category %s gives %s", async (sequence, weekIndex, shortCode, expected) => {
    const r = readers(
      overview({
        cycle: { id: CYCLE, sequence },
        categories: [category({ id: "c", shortCode, priority: "need", wantOrder: null }, 0)],
      }),
    );
    const code = await r.resolveTransferCode("u1", { cycleId: CYCLE, weekIndex, categoryId: "c" });
    expect(code).toBe(expected);
    expect(r.calls).toEqual([{ url: "http://budget:4002/budget/overview", user: "u1" }]);
  });

  it("refuses a cycle or category budget does not know, never inventing a code", async () => {
    const r = readers(overview());
    await expect(
      r.resolveTransferCode("u1", { cycleId: "other", weekIndex: 1, categoryId: "c-food" }),
    ).rejects.toThrow();
    await expect(
      r.resolveTransferCode("u1", { cycleId: CYCLE, weekIndex: 1, categoryId: "nope" }),
    ).rejects.toThrow();
  });

  it("throws when budget is unavailable so the event is redelivered", async () => {
    const r = readers({ ok: false }, 503);
    await expect(
      r.resolveTransferCode("u1", { cycleId: CYCLE, weekIndex: 1, categoryId: "c-food" }),
    ).rejects.toThrow();
  });
});

describe("readWantList", () => {
  it("lists only want categories in the user's order with the unspent limit, never negative", async () => {
    const r = readers(overview());
    const wants = await r.readWantList("u1", { cycleId: CYCLE, weekIndex: 2 });
    expect(wants).toEqual([
      { categoryId: "c-gadget", remainingLimitVnd: 120_000 },
      { categoryId: "c-fun", remainingLimitVnd: 300_000 },
      { categoryId: "c-over", remainingLimitVnd: 0 },
    ]);
  });

  it("refuses another cycle than the one budget holds", async () => {
    const r = readers(overview());
    await expect(r.readWantList("u1", { cycleId: "other", weekIndex: 1 })).rejects.toThrow();
  });
});

describe("isPenaltySavingsAccount", () => {
  it.each([
    ["the account code", "pen", true],
    ["the trailing digits of the number", "4321", true],
    ["another account's code", "MAIN", false],
    ["another account's digits", "9876", false],
    ["an unknown hint", "0000", false],
  ])("%s: %s is %s", async (_name, hint, expected) => {
    const r = readers(overview());
    expect(await r.isPenaltySavingsAccount("u1", hint)).toBe(expected);
  });
});

describe("a cycle that is not the one in force", () => {
  it.each([
    [
      "resolveTransferCode",
      (r: ReturnType<typeof readers>) =>
        r.resolveTransferCode("u1", { cycleId: "old", weekIndex: 1, categoryId: "c-food" }),
    ],
    [
      "readWantList",
      (r: ReturnType<typeof readers>) => r.readWantList("u1", { cycleId: "old", weekIndex: 1 }),
    ],
  ])("%s throws and warns 'cycle not readable' with the cycle id only", async (_n, call) => {
    const warnings: unknown[][] = [];
    const base = readers(overview());
    const r = {
      ...base,
      ...createBudgetReaders({
        budgetUrl: () => "http://budget:4002",
        fetchFn: (async () => new Response(JSON.stringify(overview()))) as never,
        warn: (...args) => void warnings.push(args),
      }),
    };
    await expect(call(r)).rejects.toThrow();
    expect(warnings).toEqual([["cycle not readable", { cycleId: "old" }]]);
  });
});
