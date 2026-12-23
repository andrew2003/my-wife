import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { OverLimitResponseSchema, parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { createTransactionHandler } from "../src/transactions";
import { createWeekClosedHandler } from "../src/overspend";
import { announceLateOverspends } from "../src/late-spend";

const NOW = new Date("2026-03-05T10:00:00Z");
const CLOSE = new Date("2026-03-09T00:00:01Z");
const LATER = new Date("2026-03-20T09:00:00Z");
const FIRST_DAY = "2026-03-02";
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

async function seeded(publish: (e: EventEnvelope) => void = () => undefined) {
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
  const app = await createApp(config, { store, now: () => LATER, publish });
  const post = (id: string, body: unknown) =>
    app.inject({
      method: "POST",
      url: `/budget/transactions/${id}/category`,
      headers: { "x-user-id": "u1" },
      payload: body as object,
    });
  return { store, category, other, book, closeWeek1, post };
}

/**
 * A correction that removes an overspend says so with `overspend.detected` and an excess of 0, so
 * `rules` can retract the penalty (MW-676).
 */
async function removed(publish: (e: EventEnvelope) => void) {
  const s = await seeded(publish);
  await s.book(60_000);
  const moved = await s.book(90_000);
  await s.closeWeek1();
  const correct = () => s.post(moved.id, { categoryId: s.other.id });
  const record = () => s.store.get("u1")!;
  return { ...s, correct, record };
}

describe("a correction that removes an overspend", () => {
  it("announces an excess of 0 once and keeps no overspend row", async () => {
    const sent: EventEnvelope[] = [];
    const s = await removed((e) => void sent.push(e));
    await s.correct();
    await s.correct();

    const overspends = sent.filter((e) => e.type === "overspend.detected");
    expect(overspends).toHaveLength(1);
    expect(parseEvent(overspends[0])).toMatchObject({ success: true });
    expect(overspends[0]).toMatchObject({
      id: `overspend-${s.record().cycle.id}-1-${s.category.id}`,
      payload: { weekIndex: 1, categoryId: s.category.id, spentVnd: 60_000, excessVnd: 0 },
    });
    expect(s.record().overspends).toEqual([]);
    expect(s.record().limitAdjustments).toEqual([]);
  });

  it("keeps a removal that could not be sent owed, and shows no row for it", async () => {
    const sent: EventEnvelope[] = [];
    let down = true;
    const s = await removed((e) => {
      if (down && e.type === "overspend.detected") throw new Error("bus down");
      sent.push(e);
    });
    expect((await s.correct()).statusCode).toBe(500);
    const app = await createApp(config, { store: s.store, now: () => LATER });
    const res = await app.inject({
      method: "GET",
      url: "/budget/over-limit",
      headers: { "x-user-id": "u1" },
    });
    const list = OverLimitResponseSchema.parse(res.json());
    expect(list.ok && list.data.items).toEqual([]);

    down = false;
    await announceLateOverspends(
      { store: s.store, publish: (e) => void sent.push(e) },
      "u1",
      s.record().cycle.id,
      LATER,
    );
    expect(sent.filter((e) => e.type === "overspend.detected")).toMatchObject([
      { payload: { excessVnd: 0 } },
    ]);
    expect(s.record().overspends).toEqual([]);
  });

  it("announces the excess again when the overspend comes back", async () => {
    const sent: EventEnvelope[] = [];
    const s = await removed((e) => void sent.push(e));
    await s.correct();
    const moved = s.record().transactions.find((t) => t.amountVnd === 90_000)!;
    await s.post(moved.id, { categoryId: s.category.id });
    expect(
      sent
        .filter((e) => e.type === "overspend.detected")
        .map((e) => e.payload as { categoryId: string; excessVnd: number })
        .filter((p) => p.categoryId === s.category.id)
        .map((p) => p.excessVnd),
    ).toEqual([0, 50_000]);
  });
});
