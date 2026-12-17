import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionHandler } from "../src/transactions";
import { createWeekClosedHandler } from "../src/overspend";
import { buildHistory, paginate } from "../src/history";

const NOW = new Date("2026-03-05T10:00:00Z");
const CLOSE = new Date("2026-03-30T00:00:01Z");
const FIRST_DAY = "2026-03-02";
const headers = { "x-user-id": "u1" };
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

async function seeded() {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  const newId = () => `id-${++n}`;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = store.get("u1")!;
  record.cycle.state = "running";
  record.cycle.firstDay = FIRST_DAY;
  record.cycle.weeks = 4;
  // Only two variable categories carry a limit, so the expected totals are easy to read.
  const gt = record.categories.find((c) => c.shortCode === "GT")!;
  const other = record.categories.find((c) => c.id !== gt.id && c.kind === "variable")!;
  for (const c of record.categories) c.cycleLimitVnd = 0;
  gt.cycleLimitVnd = 400_000; // weekly 100,000
  other.cycleLimitVnd = 400_000; // weekly 100,000
  const spend = createTransactionHandler({
    store,
    now: () => NOW,
    newId,
    publish: () => undefined,
  });
  let r = 0;
  const book = async (memo: string, amount: number, at: string) => {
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
        amountVnd: amount,
        currency: "VND",
        counterparty: null,
        memo,
        occurredAt: at,
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
  };
  const handle = createWeekClosedHandler({
    store,
    now: () => CLOSE,
    publish: () => undefined,
    readSettings: async () => ({}),
  });
  const close = (index: number, firstDay: string) =>
    handle({
      id: `wc-${index}`,
      type: "week.closed",
      occurredAt: CLOSE.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: `w-${firstDay}`, firstDay, weekIndexInCycle: index },
    } as unknown as EventEnvelope);
  return { store, record, gt, other, book, close };
}

/** Week 1: GT 150,000 (50,000 over). Week 2: GT 30,000 against 50,000 left. Week 3 stays open. */
async function history() {
  const s = await seeded();
  await s.book("GT", 150_000, "2026-03-03T10:00:00Z");
  await s.close(1, "2026-03-02");
  await s.book("GT", 30_000, "2026-03-10T10:00:00Z");
  await s.book(s.other.shortCode, 20_000, "2026-03-11T10:00:00Z");
  await s.close(2, "2026-03-09");
  return s;
}

describe("criterion 1: summary per closed week", () => {
  it("returns planned, spent, over-limit and penalties, newest week first", async () => {
    const s = await history();
    const { weeks } = buildHistory(s.store.get("u1")!, 1000);
    expect(weeks.map((w) => w.weekIndex)).toEqual([2, 1]);
    expect(weeks).toEqual([
      expect.objectContaining({
        weekIndex: 2,
        firstDay: "2026-03-09",
        plannedVnd: 150_000, // 50,000 (after the deduction) + 100,000
        spentVnd: 50_000,
        overLimitVnd: 0,
        penaltyVnd: 0,
      }),
      expect.objectContaining({
        weekIndex: 1,
        firstDay: "2026-03-02",
        plannedVnd: 200_000,
        spentVnd: 150_000,
        overLimitVnd: 50_000,
        penaltyVnd: 50_000,
      }),
    ]);
  });

  it("a week that is not closed has no summary", async () => {
    const s = await seeded();
    expect(buildHistory(s.store.get("u1")!, 1000).weeks).toEqual([]);
  });
});

describe("criterion 1: summary per cycle", () => {
  it("adds up the closed weeks of the cycle", async () => {
    const s = await history();
    const { cycles } = buildHistory(s.store.get("u1")!, 1000);
    expect(cycles).toEqual([
      {
        cycleId: s.record.cycle.id,
        sequence: s.record.cycle.sequence,
        firstDay: FIRST_DAY,
        state: "running",
        weeksClosed: 2,
        weeks: 4,
        plannedVnd: 350_000,
        spentVnd: 200_000,
        overLimitVnd: 50_000,
        penaltyVnd: 50_000,
      },
    ]);
  });

  it("is empty before any week closed", async () => {
    const s = await seeded();
    expect(buildHistory(s.store.get("u1")!, 1000).cycles).toEqual([]);
  });
});

describe("pagination (pure)", () => {
  const items = [1, 2, 3, 4, 5];
  it.each([
    { name: "first page", page: 1, size: 2, expected: [1, 2] },
    { name: "last partial page", page: 3, size: 2, expected: [5] },
    { name: "beyond the end", page: 4, size: 2, expected: [] },
    { name: "one big page", page: 1, size: 10, expected: items },
  ])("$name", ({ page, size, expected }) => {
    expect(paginate(items, page, size)).toEqual({
      items: expected,
      page,
      pageSize: size,
      total: 5,
    });
  });
});

describe("history routes", () => {
  async function app(withHistory = true) {
    const s = withHistory ? await history() : await seeded();
    return { s, app: await createApp(config, { store: s.store, now: () => CLOSE }) };
  }

  it("requires the gateway user id and a cycle", async () => {
    const { app: a } = await app();
    expect((await a.inject({ method: "GET", url: "/budget/history/weeks" })).statusCode).toBe(401);
    const empty = await createApp(config, { store: new MemorySampleBudgetStore() });
    const res = await empty.inject({ method: "GET", url: "/budget/history/weeks", headers });
    expect(res.statusCode).toBe(404);
  });

  it("pages the weeks", async () => {
    const { app: a } = await app();
    const res = await a.inject({
      method: "GET",
      url: "/budget/history/weeks?page=2&pageSize=1",
      headers,
    });
    const body = res.json();
    expect(body.data).toMatchObject({ page: 2, pageSize: 1, total: 2 });
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({ weekIndex: 1, overLimitVnd: 50_000 });
  });

  it("pages the cycles", async () => {
    const { app: a } = await app();
    const res = await a.inject({ method: "GET", url: "/budget/history/cycles", headers });
    expect(res.json().data).toMatchObject({ page: 1, total: 1 });
    expect(res.json().data.items[0]).toMatchObject({ spentVnd: 200_000, penaltyVnd: 50_000 });
  });

  it.each(["page=0", "pageSize=0", "pageSize=1000", "page=x"])("rejects %s", async (q) => {
    const { app: a } = await app();
    const res = await a.inject({ method: "GET", url: `/budget/history/weeks?${q}`, headers });
    expect(res.statusCode).toBe(400);
  });
});

describe("criterion 2: data for the Google Sheets export (read by sync, MW-255)", () => {
  it("returns every week and cycle without paging", async () => {
    const s = await history();
    const a = await createApp(config, { store: s.store, now: () => CLOSE });
    const res = await a.inject({ method: "GET", url: "/budget/history/export", headers });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.weeks).toHaveLength(2);
    expect(data.cycles).toHaveLength(1);
    expect(data.cycles[0].spentVnd).toBe(200_000);
  });
});
