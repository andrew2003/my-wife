import { describe, expect, it } from "vitest";
import { createBudgetReaders, CycleNotFoundError } from "../src/budget-readers";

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
    const r = routed({});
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

  it("refuses another cycle than the ones budget holds", async () => {
    const r = routed({});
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

/** Answers the overview with the cycle in force and `/budget/cycles/:id` from `cycles`. */
function routed(cycles: Record<string, unknown>, inForce = overview()) {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(url.replace("http://budget:4002", ""));
    if (url.endsWith("/budget/overview")) return Response.json(inForce);
    const id = decodeURIComponent(url.split("/budget/cycles/")[1]!);
    return id in cycles
      ? Response.json({ ok: true, data: cycles[id] })
      : Response.json({ ok: false, error: { code: "budget.cycle_not_found" } }, { status: 404 });
  }) as never;
  return { calls, ...createBudgetReaders({ budgetUrl: () => "http://budget:4002", fetchFn }) };
}

const closedCycle = {
  cycle: { id: "old", sequence: 1 },
  categories: [
    {
      category: { id: "o-food", shortCode: "an", priority: "need", wantOrder: null },
      cycleRemainingVnd: 10,
    },
    {
      category: { id: "o-fun", shortCode: "vui", priority: "want", wantOrder: 2 },
      cycleRemainingVnd: 250_000,
    },
    {
      category: { id: "o-gadget", shortCode: "dt", priority: "want", wantOrder: 1 },
      cycleRemainingVnd: -9_000,
    },
  ],
};

describe("a cycle that is not the one in force", () => {
  it.each([
    // sequence, week, category, expected code
    [1, 3, "o-food", "MW-PH-C01W3-AN"],
    [1, 1, "o-fun", "MW-PH-C01W1-VUI"],
  ])("resolves the code from the closed cycle %i week %i %s", async (_s, week, cat, expected) => {
    const r = routed({ old: closedCycle });
    const code = await r.resolveTransferCode("u1", {
      cycleId: "old",
      weekIndex: week,
      categoryId: cat,
    });
    expect(code).toBe(expected);
    expect(r.calls).toContain("/budget/cycles/old");
  });

  it("lists the want categories of the closed cycle in the user's order, remaining never negative", async () => {
    const r = routed({ old: closedCycle });
    expect(await r.readWantList("u1", { cycleId: "old", weekIndex: 2 })).toEqual([
      { categoryId: "o-gadget", remainingLimitVnd: 0 },
      { categoryId: "o-fun", remainingLimitVnd: 250_000 },
    ]);
  });

  it("does not read the cycle route for the cycle in force", async () => {
    const r = routed({});
    await r.readWantList("u1", { cycleId: CYCLE, weekIndex: 2 });
    expect(r.calls).toEqual(["/budget/overview"]);
  });

  it("throws CycleNotFoundError on a typed 404, so the event is not retried forever", async () => {
    const r = routed({});
    const err = await r
      .readWantList("u1", { cycleId: "ghost", weekIndex: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CycleNotFoundError);
    const err2 = await r
      .resolveTransferCode("u1", { cycleId: "ghost", weekIndex: 1, categoryId: "x" })
      .catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(CycleNotFoundError);
  });

  it("keeps a failure of budget retryable: a 503 is a plain error, not CycleNotFoundError", async () => {
    const fetchFn = (async (url: string) =>
      url.endsWith("/budget/overview")
        ? Response.json(overview())
        : new Response("down", { status: 503 })) as never;
    const r = createBudgetReaders({ budgetUrl: () => "http://budget:4002", fetchFn });
    const err = await r.readWantList("u1", { cycleId: "old", weekIndex: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CycleNotFoundError);
  });

  it("refuses a category the closed cycle does not hold", async () => {
    const r = routed({ old: closedCycle });
    await expect(
      r.resolveTransferCode("u1", { cycleId: "old", weekIndex: 1, categoryId: "nope" }),
    ).rejects.toThrow();
  });
});

describe("readCategoryNames", () => {
  const named = (id: string, name: string) => ({
    category: { id, name, shortCode: "x", priority: "want", wantOrder: 1 },
    cycleRemainingVnd: 0,
  });
  function namedReaders(pageItems: { cycleId: string }[], cycles: Record<string, unknown>) {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/budget/overview")) {
        return Response.json({
          ok: true,
          data: {
            cycle: { id: "now", sequence: 3 },
            bankAccounts: [],
            categories: [
              {
                category: { id: "c-now", name: "Eating out", shortCode: "an", priority: "want" },
                remainingVnd: 0,
              },
            ],
          },
        });
      }
      if (url.includes("/budget/history/cycles")) {
        return Response.json({
          ok: true,
          data: { items: pageItems, page: 1, pageSize: 100, total: pageItems.length },
        });
      }
      const id = url.split("/budget/cycles/")[1] ?? "";
      return cycles[id]
        ? Response.json({ ok: true, data: cycles[id] })
        : Response.json({ ok: false, error: { code: "budget.cycle_not_found" } }, { status: 404 });
    }) as never;
    return { urls, ...createBudgetReaders({ budgetUrl: () => "http://budget:4002", fetchFn }) };
  }

  it("names categories of the running cycle from the overview alone", async () => {
    const r = namedReaders([], {});
    expect(await r.readCategoryNames("u1", ["c-now"])).toEqual({ "c-now": "Eating out" });
    expect(r.urls.some((u) => u.includes("history"))).toBe(false);
  });

  it("finds a category of an earlier cycle through the cycle history and leaves unknown ids out", async () => {
    const r = namedReaders([{ cycleId: "old" }], {
      old: { cycle: { id: "old", sequence: 2 }, categories: [named("c-old", "Entertainment")] },
    });
    expect(await r.readCategoryNames("u1", ["c-now", "c-old", "c-ghost"])).toEqual({
      "c-now": "Eating out",
      "c-old": "Entertainment",
    });
  });

  it("asks budget nothing for no ids", async () => {
    const r = namedReaders([], {});
    expect(await r.readCategoryNames("u1", [])).toEqual({});
    expect(r.urls).toEqual([]);
  });
});

describe("readSignedCycleWeeks", () => {
  const found = (weeks: unknown) => ({ ok: true, data: { cycle: { id: CYCLE, weeks } } });

  it("reads the length of the named cycle", async () => {
    const r = readers(found(6));
    expect(await r.readSignedCycleWeeks("u1", CYCLE)).toBe(6);
    expect(r.calls).toEqual([{ url: `http://budget:4002/budget/cycles/${CYCLE}`, user: "u1" }]);
  });

  it("is unknown for a cycle budget does not hold", async () => {
    const r = readers({ ok: false, error: { code: "budget.cycle_not_found" } }, 404);
    expect(await r.readSignedCycleWeeks("u1", CYCLE)).toBeUndefined();
  });

  it.each([
    ["budget fails", { ok: false }, 500],
    ["the length is missing", found(undefined), 200],
    ["the length is not a whole number of weeks", found(0), 200],
  ])("throws when %s", async (_name, body, status) => {
    await expect(readers(body, status).readSignedCycleWeeks("u1", CYCLE)).rejects.toThrow();
  });
});
