import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BudgetHistoryCyclesResponseSchema,
  BudgetHistoryExportResponseSchema,
  BudgetHistoryWeeksResponseSchema,
  BudgetOverviewResponseSchema,
  OverLimitResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { buildFundRequests, createApp, MemorySampleBudgetStore } from "../src/index";
import {
  DEMO_TEMPLATE_RECEIPT_ID,
  demoBalanceSnapshots,
  demoHistoryWeekFaults,
  seedDemoBudget,
  DEMO_MAIL_SENDER,
} from "../src/demo-seed";
import { withConfirmationRows } from "../src/confirmation-anomalies";
import { buildOverview } from "../src/overview";
import { validatePlan } from "../src/plan-checks";
import { MemoryWeeklyMenuStore } from "../src/weekly-menu";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const USER = "demo-user";
const headers = { "x-user-id": USER };

async function seeded() {
  const store = new MemorySampleBudgetStore();
  const published: EventEnvelope[] = [];
  const result = await seedDemoBudget({
    store,
    userId: USER,
    now: () => NOW,
    locale: "en",
    publish: (e) => void published.push(e),
  });
  return { store, published, result };
}

describe("seedDemoBudget", () => {
  it("leaves a running cycle with every account funded and an audit trail", async () => {
    const { store, result } = await seeded();
    const record = store.get(USER)!;
    expect(result).toBe("seeded");
    expect(record.cycle.state).toBe("running");
    expect(record.cycle.openedAt).not.toBeNull();
    const required = buildFundRequests({
      sequence: record.cycle.sequence,
      accounts: record.accounts,
      categories: record.categories,
    });
    for (const t of required.filter((r) => r.requiredVnd > 0)) {
      const funding = record.fundings.find((f) => f.bankAccountId === t.bankAccountId)!;
      expect(funding.amountVnd).toBe(t.requiredVnd);
    }
    expect(record.audit.length).toBeGreaterThan(0);
    expect(record.announced && record.fundsAnnounced && record.openedAnnounced).toBe(true);
  });

  it("is idempotent: a second call changes nothing", async () => {
    const { store } = await seeded();
    const before = JSON.stringify(store.get(USER));
    const again = await seedDemoBudget({
      store,
      userId: USER,
      now: () => new Date(NOW.getTime() + 86_400_000),
      locale: "en",
      publish: () => undefined,
    });
    expect(again).toBe("exists");
    expect(JSON.stringify(store.get(USER))).toBe(before);
  });
});

describe("seeding early on a Monday in Vietnam", () => {
  it.each<[string, string]>([
    ["Monday 00:00", "2026-03-01T17:00:00.000Z"],
    ["Monday 06:59", "2026-03-01T23:59:00.000Z"],
    ["Sunday 23:59 of the same week", "2026-03-08T16:59:00.000Z"],
  ])("%s: the cycle is in its second week", async (_name, at) => {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => new Date(at), locale: "en" });
    const record = store.get(USER)!;
    expect(record.cycle.firstDay).toBe("2026-02-23");
    expect(buildOverview(record, new Date(at), 1_000).weekIndex).toBe(2);
  });
});

describe("demo user budget routes", () => {
  it("serves the overview with a running cycle", async () => {
    const { store } = await seeded();
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    expect(res.statusCode).toBe(200);
    const body = BudgetOverviewResponseSchema.parse(res.json());
    expect(body.ok && body.data.cycle.state).toBe("running");
  });

  it("serves the funding transfer list for the running cycle", async () => {
    const { store } = await seeded();
    const record = store.get(USER)!;
    const app = await createApp(config, { store, now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/budget/funding", headers });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      data: { cycle: { state: string }; accounts: { requiredVnd: number; funded: boolean }[] };
    };
    expect(body.data.cycle.state).toBe("running");
    expect(body.data.accounts.length).toBeGreaterThan(0);
    expect(body.data.accounts.every((a) => a.funded)).toBe(true);
    const total = body.data.accounts.reduce((s, a) => s + a.requiredVnd, 0);
    expect(total).toBe(record.categories.reduce((s, c) => s + c.cycleLimitVnd, 0));
  });

  it("proposes a weekly menu for every week of the cycle when a menu store is given", async () => {
    const store = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    await seedDemoBudget({ store, userId: USER, now: () => NOW, locale: "en", menus });
    const { cycle } = store.get(USER)!;
    for (let week = 1; week <= cycle.weeks; week += 1) {
      const found = await menus.find(USER, cycle.id, week);
      expect(found?.status).toBe("proposed");
      expect(found?.menu.length).toBeGreaterThan(0);
    }
  });

  it("serves the menu of the current week through the read route", async () => {
    const store = new MemorySampleBudgetStore();
    const menus = new MemoryWeeklyMenuStore();
    await seedDemoBudget({ store, userId: USER, now: () => NOW, locale: "vi", menus });
    const app = await createApp(config, { store, weeklyMenuStore: menus, now: () => NOW });
    const res = await app.inject({
      method: "GET",
      url: "/budget/weekly-menu?weekIndex=1",
      headers,
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("seedDemoBudget on the canvas clock", () => {
  /** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh, the moment the artboards draw. */
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function overviewAt(now: Date) {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => now, locale: "en" });
    const app = await createApp(config, { store, now: () => now });
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const body = BudgetOverviewResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("no overview");
    return body.data;
  }

  it("is in week 2 of the cycle that started on Monday 16 November", async () => {
    const data = await overviewAt(CANVAS_NOW);
    expect(data.cycle.firstDay).toBe("2026-11-16");
    expect([data.weekIndex, data.cycle.weeks]).toEqual([2, 4]);
    expect(data.cycleTotalVnd).toBe(10_000_000);
    expect(data.weekLimitVnd).toBe(2_500_000);
    expect(data.weekSpentVnd).toBe(260_000);
  });

  it.each([
    ["just after the week began", "2026-11-23T00:00:00.000Z"],
    ["Sunday late at night local", "2026-11-29T16:59:00.000Z"],
  ])("spends in the current week and never in the future (%s)", async (_name, iso) => {
    const data = await overviewAt(new Date(iso));
    expect(data.weekIndex).toBe(2);
    expect(data.weekSpentVnd).toBe(260_000);
    for (const t of data.transactions) {
      expect(Date.parse(t.occurredAt)).toBeLessThanOrEqual(Date.parse(iso));
    }
  });
});

describe("overview demo data of the Budget artboard", () => {
  /** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function canvas(locale: "vi" | "en") {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale });
    const app = await createApp(config, { store, now: () => CANVAS_NOW });
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const body = BudgetOverviewResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("no overview");
    return { store, data: body.data };
  }

  it.each([
    ["vi", ["Ăn uống", "Đi lại", "Nhà cửa, hoá đơn", "Ăn ngoài, cà phê", "Giải trí"]],
    ["en", ["Food", "Transport", "Housing and bills", "Eating out and coffee", "Entertainment"]],
  ] as const)("has the five categories of the artboard (%s)", async (locale, names) => {
    const { data } = await canvas(locale);
    expect(
      data.categories.map(({ category: c }) => [
        c.name,
        c.shortCode,
        c.priority,
        c.kind,
        c.cycleLimitVnd,
      ]),
    ).toEqual([
      [names[0], "AU", "need", "variable", 3_200_000],
      [names[1], "DL", "need", "variable", 1_200_000],
      [names[2], "NH", "need", "variable", 2_400_000],
      [names[3], "AN", "want", "variable", 1_600_000],
      [names[4], "GT", "want", "variable", 1_600_000],
    ]);
    expect(data.cycleTotalVnd).toBe(10_000_000);
  });

  it.each([
    ["vi", ["Cơm trưa", "Gửi xe", "Cà phê với bạn", "Đổ xăng", "Đi chợ", "Tiền điện"]],
    ["en", ["Lunch", "Parking", "Coffee with a friend", "Fuel", "Groceries", "Electricity bill"]],
  ] as const)("has the funding and six booked rows, newest first (%s)", async (locale, memos) => {
    const { data } = await canvas(locale);
    const code = (id: string | null) =>
      data.categories.find((c) => c.category.id === id)?.category.shortCode;
    expect(
      data.transactions.map((t) => [
        t.occurredAt,
        t.memo,
        t.amountVnd,
        code(t.categoryId),
        t.direction,
        t.reconciliationResult,
      ]),
    ).toEqual([
      ["2026-11-28T05:14:00.000Z", memos[0], 60_000, "AU", "out", "matched"],
      ["2026-11-28T00:40:00.000Z", memos[1], 5_000, "DL", "out", "matched"],
      ["2026-11-26T08:02:00.000Z", memos[2], 120_000, "AN", "out", "matched"],
      ["2026-11-24T11:20:00.000Z", memos[3], 35_000, "DL", "out", "matched"],
      ["2026-11-20T10:45:00.000Z", memos[4], 210_000, "AU", "out", "matched"],
      ["2026-11-18T02:10:00.000Z", memos[5], 450_000, "NH", "out", "matched"],
      ["2026-11-16T00:05:00.000Z", "MW-F-C04-CT", 7_600_000, undefined, "in", "matched"],
      ["2026-11-16T00:05:00.000Z", "MW-F-C04-HD", 2_400_000, undefined, "in", "matched"],
    ]);
  });

  it("funds the spending account CT with the code of cycle 4", async () => {
    const { data } = await canvas("en");
    const spending = data.bankAccounts.find((a) => a.code === "CT")!;
    expect(spending.kind).toBe("spending");
    expect(data.cycle.sequence).toBe(4);
    expect(data.transactions.find((t) => t.fundingCode === "MW-F-C04-CT")).toMatchObject({
      transactionType: "cycle_funding",
      bankAccountId: spending.id,
      amountVnd: 7_600_000,
      weekIndex: 1,
    });
    expect([data.todayInVnd, data.weekInVnd, data.cycleInVnd]).toEqual([0, 0, 10_000_000]);
  });

  it("has one open unknown expense that is offered all five categories", async () => {
    const { store, data } = await canvas("en");
    // Without ingest the receipt waiting for confirmation is a bare held row (MW-493): no expense.
    const withExpense = data.anomalies.filter((a) => a.expense);
    expect(withExpense).toHaveLength(1);
    expect(data.anomalies.map((a) => a.id)).toEqual([
      withExpense[0]!.id,
      "held-demo-template-receipt",
    ]);
    expect(data.anomalies[0]!.expense).toEqual({
      amountVnd: 40_000,
      occurredAt: "2026-11-28T01:02:00.000Z",
      memo: "",
      offeredCategoryIds: data.categories.map((c) => c.category.id),
    });
    expect(store.get(USER)!.audit.some((a) => a.action === "anomaly_opened")).toBe(true);
  });

  it("adds up to the figures the artboard shows", async () => {
    const { data } = await canvas("en");
    expect(data.weekSpentVnd).toBe(260_000);
    expect(data.todaySpentVnd).toBe(105_000);
    expect(data.cycleSpentVnd).toBe(920_000);
    expect(data.cycleRemainingVnd).toBe(9_080_000);
    expect(data.categories[0]!.cycleSpentVnd).toBe(270_000);
  });
});

describe("demo debts (MW-375)", () => {
  it.each(["vi", "en"] as const)("%s: the two debts of the Budget artboard", async (locale) => {
    const store = new MemorySampleBudgetStore();
    const at = new Date("2026-11-28T02:35:00.000Z");
    await seedDemoBudget({ store, userId: USER, now: () => at, locale });
    const record = store.get(USER)!;
    expect(
      record.debts.map((d) => [
        d.kind,
        d.person,
        d.amountVnd,
        d.settledVnd,
        d.state,
        d.dueAt,
        d.fundingCategoryId,
      ]),
    ).toEqual([
      [
        "receivable",
        "Minh",
        500_000,
        200_000,
        "partially_settled",
        "2026-12-05T05:00:00.000Z",
        null,
      ],
      ["payable", "Lan", 200_000, 0, "open", "2026-11-30T05:00:00.000Z", null],
    ]);
    expect(record.audit.filter((a) => a.action === "debt_opened")).toHaveLength(2);
    expect(record.debts.every((d) => d.openedAnnounced)).toBe(true);
  });
});

describe("seedDemoBudget with a store whose find() returns a copy (MW-402)", () => {
  class CopyingStore extends MemorySampleBudgetStore {
    override async find(userId: string) {
      const found = await super.find(userId);
      return found && structuredClone(found);
    }
  }

  it("books the funding with the new account code", async () => {
    const store = new CopyingStore();
    await seedDemoBudget({ store, userId: USER, now: () => NOW, locale: "en" });
    const record = store.get(USER)!;
    const spending = record.accounts.find((a) => a.kind === "spending")!;
    expect(spending.code).toBe("CT");
    const funding = record.fundings.find((f) => f.bankAccountId === spending.id)!;
    expect(funding.fundingCode).toBe("MW-F-C04-CT");
    expect(funding.memo).toBe("MW-F-C04-CT");
  });
});

describe("demo over-limit rows of the faults and penalties tab (MW-489)", () => {
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function overLimit() {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    const app = await createApp(config, { store, now: () => CANVAS_NOW });
    const res = await app.inject({ method: "GET", url: "/budget/over-limit", headers });
    return { store, body: res.json() };
  }

  it("lists Eating out in week 19 - 25/10 and Entertainment in week 05 - 11/10", async () => {
    const { body } = await overLimit();
    expect(OverLimitResponseSchema.safeParse(body).success).toBe(true);
    expect(
      body.data.items.map((i: Record<string, unknown>) => [
        i.cycleSequence,
        i.weekIndex,
        i.weekFirstDay,
        i.weekLastDay,
        i.categoryName,
        i.shortCode,
        i.weeklyLimitVnd,
        i.spentVnd,
        i.receiptCount,
        i.excessVnd,
        i.deductionVnd,
        i.deductedFromWeekFirstDay,
        i.penaltyDebt,
      ]),
    ).toEqual([
      [
        3,
        1,
        "2026-10-19",
        "2026-10-25",
        "Eating out and coffee",
        "AN",
        400_000,
        550_000,
        4,
        150_000,
        150_000,
        "2026-10-26",
        false,
      ],
      [
        2,
        3,
        "2026-10-05",
        "2026-10-11",
        "Entertainment",
        "GT",
        400_000,
        460_000,
        2,
        60_000,
        60_000,
        "2026-10-12",
        false,
      ],
    ]);
  });

  it("leaves the running cycle without an over-limit row", async () => {
    const { store, body } = await overLimit();
    const running = store.get(USER)!.cycle.id;
    expect(body.data.items.some((i: { cycleId: string }) => i.cycleId === running)).toBe(false);
  });

  it("writes no second set of rows when the seed is called again", async () => {
    const { store } = await overLimit();
    const before = store.get(USER)!.overspends.length;
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    expect(store.get(USER)!.overspends).toHaveLength(before);
    expect(before).toBe(2);
  });
});

describe("demo history of the Budget artboard (#1163)", () => {
  /** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function history() {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    const faults = demoHistoryWeekFaults(CANVAS_NOW);
    const app = await createApp(config, {
      store,
      now: () => CANVAS_NOW,
      readWeekFaults: async () => faults,
    });
    const read = async (kind: "weeks" | "cycles") =>
      (await app.inject({ method: "GET", url: `/budget/history/${kind}`, headers })).json();
    return { store, app, weeks: await read("weeks"), cycles: await read("cycles") };
  }

  it("holds cycles 3, 2 and 1, newest first, as the artboard lists them", async () => {
    const { cycles } = await history();
    expect(BudgetHistoryCyclesResponseSchema.safeParse(cycles).success).toBe(true);
    expect(
      cycles.data.items.map((c: Record<string, unknown>) => [
        c.sequence,
        c.firstDay,
        c.lastDay,
        c.trial,
        c.plannedVnd,
        c.spentVnd,
        c.faultPenaltyVnd,
        c.cleanWeeks,
      ]),
    ).toEqual([
      // The limits before the 150.000 and 60.000 deductions of the over-limit rows (MW-660).
      [3, "2026-10-19", "2026-11-15", false, 10_000_000, 9_240_000, 150_000, 2],
      [2, "2026-09-21", "2026-10-18", false, 10_000_000, 9_810_000, 0, 3],
      [1, "2026-08-24", "2026-09-20", true, 9_000_000, 8_650_000, 0, 4],
    ]);
    expect(cycles.data.total).toBe(3);
  });

  it("holds week 1 of cycle 4 and the four weeks of cycle 3, newest first", async () => {
    const { weeks } = await history();
    expect(BudgetHistoryWeeksResponseSchema.safeParse(weeks).success).toBe(true);
    expect(
      weeks.data.items
        .slice(0, 5)
        .map((w: Record<string, unknown>) => [
          w.cycleSequence,
          w.weekIndex,
          w.firstDay,
          w.plannedVnd,
          w.spentVnd,
          w.faultPoints,
          w.faultPenaltyVnd,
          w.penaltyVnd,
        ]),
    ).toEqual([
      [4, 1, "2026-11-16", 2_500_000, 660_000, 0, 0, 0],
      [3, 4, "2026-11-09", 2_500_000, 2_380_000, 0, 0, 0],
      [3, 3, "2026-11-02", 2_500_000, 2_410_000, 4, 50_000, 0],
      [3, 2, "2026-10-26", 2_500_000, 2_150_000, 0, 0, 0],
      [3, 1, "2026-10-19", 2_500_000, 2_300_000, 6, 100_000, 150_000],
    ]);
    expect(weeks.data.total).toBe(13);
  });

  it("lists every category of a week with its limit and spending, in plan order", async () => {
    const { weeks } = await history();
    const week = weeks.data.items[0];
    expect(week.categories.map((c: { name: string }) => c.name)).toEqual([
      "Food",
      "Transport",
      "Housing and bills",
      "Eating out and coffee",
      "Entertainment",
    ]);
    expect(week.categories.map((c: { limitVnd: number }) => c.limitVnd)).toEqual([
      800_000, 300_000, 600_000, 400_000, 400_000,
    ]);
  });

  it("goes over a limit only in the two weeks of the over-limit rows (MW-489)", async () => {
    const { weeks, cycles } = await history();
    const over = (items: Record<string, unknown>[]) =>
      items
        .filter((i) => i.overLimitVnd !== 0)
        .map((i) => [
          i.cycleSequence ?? i.sequence,
          i.weekIndex ?? "cycle",
          i.overLimitVnd,
          i.penaltyVnd,
        ]);
    expect(over(weeks.data.items)).toEqual([
      [3, 1, 150_000, 150_000],
      [2, 3, 60_000, 60_000],
    ]);
    expect(over(cycles.data.items)).toEqual([
      [3, "cycle", 150_000, 150_000],
      [2, "cycle", 60_000, 60_000],
    ]);
  });

  it("keeps the weekly spending of the artboard when it adds the over-limit weeks", async () => {
    const { weeks } = await history();
    const spent = (sequence: number) =>
      weeks.data.items
        .filter((w: { cycleSequence: number }) => w.cycleSequence === sequence)
        .map((w: { weekIndex: number; spentVnd: number }) => [w.weekIndex, w.spentVnd])
        .sort((a: number[], b: number[]) => a[0]! - b[0]!);
    expect(spent(3)).toEqual([
      [1, 2_300_000],
      [2, 2_150_000],
      [3, 2_410_000],
      [4, 2_380_000],
    ]);
    expect(spent(2)).toEqual([
      [1, 2_460_000],
      [2, 2_480_000],
      [3, 2_500_000],
      [4, 2_370_000],
    ]);
  });

  it("leaves the current cycle overview as it is", async () => {
    const { app } = await history();
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const { data } = BudgetOverviewResponseSchema.parse(res.json()) as {
      data: {
        cycleSpentVnd: number;
        weekSpentVnd: number;
        weekIndex: number;
        cycle: { sequence: number };
      };
    };
    expect([data.cycle.sequence, data.weekIndex, data.cycleSpentVnd, data.weekSpentVnd]).toEqual([
      4, 2, 920_000, 260_000,
    ]);
  });

  it("writes an audit record and is not seeded twice", async () => {
    const { store } = await history();
    expect(store.get(USER)!.audit.filter((a) => a.action === "history_seeded")).toHaveLength(1);
    expect(store.get(USER)!.pastCycles).toHaveLength(3);
  });

  it("keeps the rows of replaced earlier cycles out of the overview", async () => {
    const { app } = await history();
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const { data } = BudgetOverviewResponseSchema.parse(res.json()) as {
      data: { cycle: { id: string }; transactions: { cycleId: string }[] };
    };
    expect(data.transactions.length).toBeGreaterThan(0);
    expect(new Set(data.transactions.map((t) => t.cycleId))).toEqual(new Set([data.cycle.id]));
  });

  it("lists each period's transactions in the export, adding up to its spending", async () => {
    const { app } = await history();
    const res = await app.inject({ method: "GET", url: "/budget/history/export", headers });
    const { data } = BudgetHistoryExportResponseSchema.parse(res.json()) as {
      data: {
        weeks: {
          cycleSequence: number;
          weekIndex: number;
          spentVnd: number;
          transactions: { amountVnd: number; direction: string }[];
        }[];
        cycles: { sequence: number; spentVnd: number; transactions: { amountVnd: number }[] }[];
      };
    };
    const sum = (rows: { amountVnd: number }[]) => rows.reduce((a, t) => a + t.amountVnd, 0);
    for (const w of data.weeks) {
      expect(w.transactions.every((t) => t.direction === "out")).toBe(true);
      expect([w.cycleSequence, w.weekIndex, sum(w.transactions)]).toEqual([
        w.cycleSequence,
        w.weekIndex,
        w.spentVnd,
      ]);
    }
    for (const c of data.cycles) expect(sum(c.transactions)).toBe(c.spentVnd);
  });
});

describe("demo data of the budget sheet", () => {
  /** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh, the moment the artboards draw. */
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function canvas(locale: "vi" | "en") {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale });
    return store.get(USER)!;
  }

  it("runs cycle 4 from 16/11 in week 2 with four even weeks of 2.500.000", async () => {
    const record = await canvas("en");
    const overview = buildOverview(record, CANVAS_NOW, 1_000);
    expect(record.cycle.sequence).toBe(4);
    expect(record.cycle.firstDay).toBe("2026-11-16");
    expect(record.cycle.weeks).toBe(4);
    expect(overview.weekIndex).toBe(2);
    expect(record.plan!.totalVnd).toBe(10_000_000);
    expect(record.plan!.weekSplit).toBe("even");
    expect(record.plan!.weekLimitsVnd).toEqual([2_500_000, 2_500_000, 2_500_000, 2_500_000]);
  });

  it("creates the next cycle's dates 14/12 to 10/01 from the running cycle", async () => {
    const record = await canvas("en");
    const nextFirst = new Date(Date.parse(`${record.cycle.firstDay}T00:00:00Z`));
    nextFirst.setUTCDate(nextFirst.getUTCDate() + 7 * record.cycle.weeks);
    const nextLast = new Date(nextFirst.getTime() + (7 * record.cycle.weeks - 1) * 86_400_000);
    expect([nextFirst, nextLast].map((d) => d.toISOString().slice(0, 10))).toEqual([
      "2026-12-14",
      "2027-01-10",
    ]);
  });

  it.each(["vi", "en"] as const)(
    "has spending CT, bills HD, penalty savings TP and no savings account (%s)",
    async (locale) => {
      const { accounts } = await canvas(locale);
      expect(accounts.map((a) => [a.kind, a.code])).toEqual([
        ["spending", "CT"],
        ["spending", "HD"],
        ["penalty_savings", "TP"],
      ]);
      expect(new Set(accounts.map((a) => a.accountNumber)).size).toBe(accounts.length);
    },
  );

  it("manages each category from the account of the artboard", async () => {
    const record = await canvas("en");
    const codeOf = (id: string) => record.accounts.find((a) => a.id === id)!.code;
    expect(
      record.categories.map((c) => [c.shortCode, c.cycleLimitVnd, codeOf(c.bankAccountId)]),
    ).toEqual([
      ["AU", 3_200_000, "CT"],
      ["DL", 1_200_000, "CT"],
      ["NH", 2_400_000, "HD"],
      ["AN", 1_600_000, "CT"],
      ["GT", 1_600_000, "CT"],
    ]);
  });

  it("matches every check and funds 10.000.000 through the accounts", async () => {
    const record = await canvas("en");
    const checks = validatePlan(record);
    expect(checks.ok).toBe(true);
    expect(checks.problems).toEqual([]);
    const sum = (v: readonly number[]) => v.reduce((a, b) => a + b, 0);
    expect(sum(record.plan!.weekLimitsVnd)).toBe(record.plan!.totalVnd);
    expect(sum(record.categories.map((c) => c.cycleLimitVnd))).toBe(record.plan!.totalVnd);
    const required = buildFundRequests({
      sequence: record.cycle.sequence,
      accounts: record.accounts,
      categories: record.categories,
    });
    const byCode = Object.fromEntries(
      required.map((r) => [
        record.accounts.find((a) => a.id === r.bankAccountId)!.code,
        r.requiredVnd,
      ]),
    );
    expect(byCode).toEqual({ CT: 7_600_000, HD: 2_400_000 });
    expect(sum(required.map((r) => r.requiredVnd))).toBe(10_000_000);
    expect(record.fundings.map((f) => f.amountVnd).sort()).toEqual([2_400_000, 7_600_000]);
  });
});

describe("seedDemoBudget unusual transactions (MW-493)", () => {
  /** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh, the clock of the canvas. */
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function canvasApp() {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    const record = store.get(USER)!;
    // Stands in for ingest: it answers with the state of every held receipt of the seed.
    const readReceiptState = async (_userId: string, receiptId: string) => {
      const held = record.heldReceipts?.find((h) => h.receiptId === receiptId);
      return held?.facts ? { state: "needs_confirmation" as const, facts: held.facts } : undefined;
    };
    const app = await createApp(config, { store, now: () => CANVAS_NOW, readReceiptState });
    for (const snapshot of demoBalanceSnapshots(record, CANVAS_NOW)) {
      const res = await app.inject({
        method: "POST",
        url: "/budget/balance-snapshots",
        headers,
        payload: snapshot,
      });
      expect(res.statusCode).toBe(200);
    }
    const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
    const parsed = BudgetOverviewResponseSchema.parse(res.json());
    if (!parsed.ok) throw new Error("expected ok");
    return { store, record, overview: parsed.data };
  }

  it("lists the open unknown expense, the template confirmation and the balance mismatch in order", async () => {
    const { overview } = await canvasApp();
    expect(overview.anomalies.map((a) => a.kind)).toEqual([
      "unknown_receipt",
      "needs_confirmation",
      "missing_receipt",
    ]);
  });

  it("matches the data map: 40.000 unknown, 120.000 coffee read on 26/11 15:02, 25.000 gap", async () => {
    const { overview, record } = await canvasApp();
    const [unknown, template, mismatch] = overview.anomalies;
    expect(unknown!.expense).toMatchObject({
      amountVnd: 40_000,
      occurredAt: "2026-11-28T01:02:00.000Z",
    });
    expect(template!.receipt).toMatchObject({
      direction: "out",
      amountVnd: 120_000,
      memo: "Coffee with a friend",
      occurredAt: "2026-11-26T08:02:00.000Z",
    });
    const spending = record.accounts.find((a) => a.code === "CT")!;
    expect(mismatch!.missingReceipt).toMatchObject({ bankAccountId: spending.id, gapVnd: 25_000 });
    expect(mismatch!.missingReceipt!.suggestedCategoryId).toBe(
      record.categories.find((c) => c.shortCode === "AU")!.id,
    );
  });

  it("books nothing for the unconfirmed coffee: totals and the booked coffee row stay", async () => {
    const { overview, record } = await canvasApp();
    const coffee = record.transactions.filter(
      (t) => t.cycleId === record.cycle.id && t.memo === "Coffee with a friend",
    );
    expect(coffee).toHaveLength(1);
    const booked = record.transactions.filter(
      (t) => t.cycleId === record.cycle.id && t.direction === "out",
    );
    expect(booked).toHaveLength(6);
    expect(booked.reduce((s, t) => s + t.amountVnd, 0)).toBe(880_000);
    expect(overview.transactions.filter((t) => t.amountVnd === 120_000)).toHaveLength(1);
    // Neither the confirmation nor the gap booked anything.
    expect(record.transactions.some((t) => t.bankTransactionRef.startsWith("balance-gap"))).toBe(
      false,
    );
  });

  it("is idempotent: a second seed adds no held receipt", async () => {
    const { store, record } = await canvasApp();
    const before = record.heldReceipts?.length;
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    expect(store.get(USER)!.heldReceipts?.length).toBe(before);
    expect(before).toBe(1);
  });
});

describe("seedDemoBudget confirming the template first (MW-501)", () => {
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  async function afterConfirmation() {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    const record = store.get(USER)!;
    let confirmed = false;
    const readReceiptState = async (_u: string, receiptId: string) => {
      const held = record.heldReceipts?.find((h) => h.receiptId === receiptId);
      return held?.facts && !confirmed
        ? { state: "needs_confirmation" as const, facts: held.facts }
        : undefined;
    };
    const app = await createApp(config, { store, now: () => CANVAS_NOW, readReceiptState });
    for (const snapshot of demoBalanceSnapshots(record, CANVAS_NOW)) {
      await app.inject({
        method: "POST",
        url: "/budget/balance-snapshots",
        headers,
        payload: snapshot,
      });
    }
    const held = record.heldReceipts!.find((h) => h.receiptId === DEMO_TEMPLATE_RECEIPT_ID)!;
    const facts = held.facts!;
    // The user confirms the read: ingest publishes the facts in receipt.parsed.
    confirmed = true;
    await app.onReceiptParsed({
      id: "e-confirm",
      type: "receipt.parsed",
      occurredAt: CANVAS_NOW.toISOString(),
      userId: USER,
      schemaVersion: 1,
      payload: {
        receiptId: held.receiptId,
        bankTransactionRef: facts.bankTransactionRef,
        bankAccountHint: facts.bankAccountHint,
        direction: facts.direction,
        amountVnd: facts.amountVnd,
        currency: "VND",
        occurredAt: facts.occurredAt,
        memo: facts.memo,
        counterparty: facts.counterparty,
        templateFingerprint: "demo-template-layout",
        sender: "demo",
      },
    } as never);
    const overview = async () => {
      const res = await app.inject({ method: "GET", url: "/budget/overview", headers });
      const parsed = BudgetOverviewResponseSchema.parse(res.json());
      if (!parsed.ok) throw new Error("expected ok");
      return parsed.data;
    };
    return { app, record, overview };
  }

  it("still books the balance gap after the template was confirmed", async () => {
    const { app, record, overview } = await afterConfirmation();
    const gap = (await overview()).anomalies.find((a) => a.kind === "missing_receipt")!;
    expect(gap.missingReceipt!.gapVnd).toBe(25_000);
    const res = await app.inject({
      method: "POST",
      url: `/budget/anomalies/${gap.id}/balance-gap`,
      headers,
      payload: { target: "category", categoryId: gap.missingReceipt!.suggestedCategoryId },
    });
    expect(res.statusCode).toBe(200);
    expect(record.transactions.some((t) => t.bankTransactionRef.startsWith("balance-gap"))).toBe(
      true,
    );
  });

  it("lists no unmatched receipt anomaly for the confirmed template", async () => {
    const { overview } = await afterConfirmation();
    const ids = (await overview()).anomalies.map((a) => a.id);
    expect(ids).not.toContain(`held-${DEMO_TEMPLATE_RECEIPT_ID}`);
    expect(ids).not.toContain(`confirm-${DEMO_TEMPLATE_RECEIPT_ID}`);
  });
});

describe("demo template receipt short code (B-93)", () => {
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  it("holds the template receipt with the Eating out short code and the plain memo", async () => {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    const held = (await store.find(USER))!.heldReceipts!.find(
      (h) => h.receiptId === DEMO_TEMPLATE_RECEIPT_ID,
    )!;
    expect(held.shortCodeHint).toBe("AN");
    expect(held.facts!.memo).toBe("Coffee with a friend");
  });

  it("reads the hint when the memo holds no transfer code, and prefers the memo code", async () => {
    const store = new MemorySampleBudgetStore();
    await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale: "en" });
    const record = (await store.find(USER))!;
    const read = async () => ({
      state: "needs_confirmation" as const,
      facts: {
        direction: "out" as const,
        amountVnd: 120_000,
        occurredAt: CANVAS_NOW.toISOString(),
        memo: "Coffee with a friend",
      },
    });
    const rows = await withConfirmationRows(record, [], read as never);
    expect(rows).toEqual([]);
    const withAnomaly = await withConfirmationRows(
      record,
      [
        {
          id: "a",
          kind: "unknown_receipt",
          subjectRef: `receipt:${DEMO_TEMPLATE_RECEIPT_ID}`,
        } as never,
      ],
      read as never,
    );
    expect(withAnomaly[0]!.receipt!.shortCode).toBe("AN");
  });
});

describe("demo bank mail of the budget sheet (MW-542)", () => {
  /** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh, the clock of the canvas. */
  const CANVAS_NOW = new Date("2026-11-28T02:35:00.000Z");

  it.each([
    ["vi", "Biên lai chuyển tiền qua tài khoản", "Thông báo giao dịch", "Tiết kiệm phạt"],
    ["en", "Transfer receipt", "Transaction notification", "Penalty savings"],
  ] as const)(
    "confirms the mail of the spending accounts only (%s)",
    async (locale, ctSubject, hdSubject, penaltyName) => {
      const store = new MemorySampleBudgetStore();
      await seedDemoBudget({ store, userId: USER, now: () => CANVAS_NOW, locale });
      const record = store.get(USER)!;
      expect(
        record.accounts.map((a) => [
          a.code,
          a.mailSender,
          a.mailSubjectKeyword,
          a.emailNotificationsConfirmed,
        ]),
      ).toEqual([
        ["CT", DEMO_MAIL_SENDER, ctSubject, true],
        ["HD", DEMO_MAIL_SENDER, hdSubject, true],
        ["TP", "", "", false],
      ]);
      expect(record.accounts[2]!.name).toBe(penaltyName);
      const confirmed = record.audit.filter((a) => a.action === "account_email_confirmed");
      expect(confirmed.map((a) => a.detail.accountId)).toEqual(
        record.accounts.slice(0, 2).map((a) => a.id),
      );
    },
  );
});
