import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { BudgetOverviewResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { buildFundRequests, createApp, MemorySampleBudgetStore } from "../src/index";
import { seedDemoBudget } from "../src/demo-seed";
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
