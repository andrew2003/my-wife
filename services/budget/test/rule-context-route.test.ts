import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");

async function setup() {
  const store = new MemorySampleBudgetStore();
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: randomUUID,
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
  const draft = async () => {
    record.cycle.state = "running";
    const res = await app.inject({
      method: "POST",
      url: "/budget/cycles/next-draft",
      headers: { "x-user-id": "u1" },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
  };
  const setCode = async (entityId: string, value: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/budget/sheet/categories?cycle=next",
      headers: { "x-user-id": "u1" },
      payload: { action: "set", entityId, field: "shortCode", value },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  return { record, read, draft, setCode };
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
      wants: wants.map((c) => ({ id: c.id, originId: c.id })),
    });
    expect(data.next).toEqual({
      cycleId: "next-cycle",
      sequence: record.cycle.sequence + 1,
      wants: wants.map((c) => ({ id: `n-${c.id}`, originId: c.id })),
    });
    expect(data.categoryOrigins[`n-${wants[0]!.id}`]).toBe(wants[0]!.id);
    expect(data.categoryOrigins[wants[0]!.id]).toBe(wants[0]!.id);
    expect(data.penaltySavingsUnlock).toEqual(record.penaltySavingsUnlock);
  });

  it.each([
    ["a renamed code", (a: string) => [[a, "NEW"]]],
    [
      "two swapped codes",
      (a: string, b: string, codeA: string, codeB: string) => [
        [a, "TMP"],
        [b, codeA],
        [a, codeB],
      ],
    ],
  ])("keeps each draft category's origin after %s", async (_name, edits) => {
    const { record, read, draft, setCode } = await setup();
    await draft();
    const before = await read();
    const [a, b] = before.next.wants;
    const codeOf = async (id: string) =>
      (await read()).next.wants.find((w: { id: string }) => w.id === id);
    const current = before.current.wants;
    const codes: Record<string, string> = Object.fromEntries(
      record.nextDraft!.categories.map((c) => [c.id, c.shortCode]),
    );
    for (const [id, code] of edits(a.id, b.id, codes[a.id]!, codes[b.id]!)) {
      await setCode(id!, code!);
    }
    expect(await codeOf(a.id)).toMatchObject({ originId: current[0].id });
    expect(await codeOf(b.id)).toMatchObject({ originId: current[1].id });
  });

  it("links cycles copied before origins were recorded by their short codes", async () => {
    const { record, read } = await setup();
    const copy = (prefix: string) =>
      record.categories.map((c) => ({ ...c, id: `${prefix}-${c.id}` }));
    const first = record.categories;
    record.pastCycles = [{ cycle: record.cycle, categories: first } as never];
    record.categories = copy("p");
    record.nextDraft = {
      cycle: { ...record.cycle, id: "next-cycle" },
      categories: record.categories.map((c) => ({ ...c, id: `n-${c.id}`, originId: c.id })),
      announced: true,
    };
    const data = await read();
    for (const c of first) {
      expect(data.categoryOrigins[`p-${c.id}`]).toBe(c.id);
      expect(data.categoryOrigins[`n-p-${c.id}`]).toBe(c.id);
    }
  });

  it("answers empty for a user without a budget", async () => {
    const { read } = await setup();
    expect(await read("nobody")).toEqual({ current: null, next: null, categoryOrigins: {} });
  });
});
