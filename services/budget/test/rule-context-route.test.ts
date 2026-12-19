import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");

async function setup() {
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
  const record = (await store.find("u1"))!;
  const app = await createApp(config, { store, now: () => NOW });
  const read = async (user = "u1") => {
    const res = await app.inject({
      method: "GET",
      url: "/internal/rule-context",
      headers: { "x-user-id": user },
    });
    return res.json().data;
  };
  return { record, read };
}

describe("GET /internal/rule-context", () => {
  it("lists the want categories of the current and drafted cycle with stable short codes", async () => {
    const { record, read } = await setup();
    const wants = record.categories
      .filter((c) => c.priority === "want")
      .sort((a, b) => (a.wantOrder ?? Infinity) - (b.wantOrder ?? Infinity));
    expect(wants.length).toBeGreaterThan(0);
    record.nextDraft = {
      cycle: { ...record.cycle, id: "next-cycle", sequence: record.cycle.sequence + 1 },
      categories: record.categories.map((c) => ({ ...c, id: `n-${c.id}` })),
      announced: true,
    };
    const data = await read();
    expect(data.current).toEqual({
      cycleId: record.cycle.id,
      sequence: record.cycle.sequence,
      wants: wants.map((c) => ({ id: c.id, shortCode: c.shortCode })),
    });
    expect(data.next).toEqual({
      cycleId: "next-cycle",
      sequence: record.cycle.sequence + 1,
      wants: wants.map((c) => ({ id: `n-${c.id}`, shortCode: c.shortCode })),
    });
    expect(data.categoryCodes[`n-${wants[0]!.id}`]).toBe(wants[0]!.shortCode);
    expect(data.categoryCodes[wants[0]!.id]).toBe(wants[0]!.shortCode);
    expect(data.penaltySavingsUnlock).toEqual(record.penaltySavingsUnlock);
  });

  it("answers empty for a user without a budget", async () => {
    const { read } = await setup();
    expect(await read("nobody")).toEqual({ current: null, next: null, categoryCodes: {} });
  });
});
