import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  CategoryCorrectionRequestSchema,
  CategoryCorrectionResponseSchema,
  OverLimitResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionHandler } from "../src/transactions";
import { createWeekClosedHandler } from "../src/overspend";

const NOW = new Date("2026-03-05T10:00:00Z");
const CLOSE = new Date("2026-03-09T00:00:01Z");
const LATER = new Date("2026-03-20T09:00:00Z");
const FIRST_DAY = "2026-03-02";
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
  const category = record.categories.find((c) => c.shortCode === "GT")!;
  category.cycleLimitVnd = 400_000; // weekly 100,000 at the default rounding
  const other = record.categories.find((c) => c.id !== category.id && c.kind === "variable")!;
  other.cycleLimitVnd = 400_000;
  const spend = createTransactionHandler({
    store,
    now: () => NOW,
    newId,
    publish: () => undefined,
  });
  let r = 0;
  const book = async (amount: number, at = NOW) => {
    r += 1;
    await spend({
      id: `ev-${r}`,
      type: "receipt.parsed",
      occurredAt: at.toISOString(),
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
        memo: "GT",
        occurredAt: at.toISOString(),
        source: "email",
        fxProvisional: false,
      },
    } as unknown as EventEnvelope);
    return store.get("u1")!.transactions.at(-1)!;
  };
  const close = createWeekClosedHandler({
    store,
    now: () => CLOSE,
    publish: () => undefined,
    readSettings: async () => ({}),
  });
  const closeWeek1 = () =>
    close({
      id: "wc-1",
      type: "week.closed",
      occurredAt: CLOSE.toISOString(),
      userId: "u1",
      schemaVersion: 1,
      payload: { weekId: `w-${FIRST_DAY}`, firstDay: FIRST_DAY, weekIndexInCycle: 1 },
    } as unknown as EventEnvelope);
  const app = await createApp(config, { store, now: () => LATER });
  const post = (id: string, body: unknown) =>
    app.inject({
      method: "POST",
      url: `/budget/transactions/${id}/category`,
      headers: { "x-user-id": "u1" },
      payload: body as object,
    });
  return { store, category, other, book, closeWeek1, post };
}

describe("POST /budget/transactions/:id/category carries the recomputed excess", () => {
  const cases = [
    {
      name: "moving out of an over-limit category clears the excess",
      first: 60_000,
      moved: 90_000,
      excess: 0,
      items: 0,
    },
    {
      name: "moving a receipt that was not needed to stay under clears it too",
      first: 100_000,
      moved: 20_000,
      excess: 0,
      items: 0,
    },
    {
      name: "moving a small receipt leaves the rest of the excess",
      first: 130_000,
      moved: 20_000,
      excess: 30_000,
      items: 1,
    },
  ];
  it.each(cases)("$name", async ({ first, moved, excess, items }) => {
    const s = await seeded();
    await s.book(first);
    const toMove = await s.book(moved);
    await s.closeWeek1();
    const res = await s.post(toMove.id, { categoryId: s.other.id });
    expect(res.statusCode).toBe(200);
    const body = CategoryCorrectionResponseSchema.parse(res.json());
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.result).toBe("reclassified");
    expect(body.data.week?.weekIndex).toBe(1);
    expect(body.data.week?.excessVnd).toBe(excess);
    expect(body.data.week?.items).toHaveLength(items);
  });

  it("an open week has no recomputed week", async () => {
    const s = await seeded();
    const t = await s.book(90_000);
    const res = await s.post(t.id, { categoryId: s.other.id });
    const body = CategoryCorrectionResponseSchema.parse(res.json());
    expect(body.ok && body.data).toEqual({ result: "reclassified", week: null });
  });

  it("repeating the correction answers unchanged with the same excess", async () => {
    const s = await seeded();
    await s.book(60_000);
    const t = await s.book(90_000);
    await s.closeWeek1();
    await s.post(t.id, { categoryId: s.other.id });
    const again = CategoryCorrectionResponseSchema.parse(
      (await s.post(t.id, { categoryId: s.other.id })).json(),
    );
    expect(again.ok && again.data.result).toBe("unchanged");
    expect(again.ok && again.data.week?.excessVnd).toBe(0);
  });

  it("the over-limit list reflects the correction and matches the response items", async () => {
    const s = await seeded();
    await s.book(130_000);
    const t = await s.book(20_000);
    await s.closeWeek1();
    const app = await createApp(config, { store: s.store, now: () => LATER });
    const read = async () => {
      const parsed = OverLimitResponseSchema.parse(
        (
          await app.inject({
            method: "GET",
            url: "/budget/over-limit",
            headers: { "x-user-id": "u1" },
          })
        ).json(),
      );
      if (!parsed.ok) throw new Error("expected ok");
      return parsed.data.items;
    };
    expect((await read())[0]?.excessVnd).toBe(50_000);
    const res = CategoryCorrectionResponseSchema.parse(
      (await s.post(t.id, { categoryId: s.other.id })).json(),
    );
    const after = await read();
    expect(after[0]?.excessVnd).toBe(30_000);
    expect(res.ok && res.data.week?.items).toEqual(after);
  });

  it("rejects a missing category id and unknown ids", async () => {
    const s = await seeded();
    const t = await s.book(10_000);
    expect((await s.post(t.id, {})).statusCode).toBe(400);
    expect((await s.post("none", { categoryId: s.other.id })).statusCode).toBe(404);
    expect((await s.post(t.id, { categoryId: "missing" })).statusCode).toBe(404);
  });

  it("the request schema needs a category id", () => {
    expect(CategoryCorrectionRequestSchema.safeParse({ categoryId: "c1" }).success).toBe(true);
    expect(CategoryCorrectionRequestSchema.safeParse({ categoryId: "" }).success).toBe(false);
  });
});
