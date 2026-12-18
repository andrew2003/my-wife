import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { AnswerQuestionResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp as gateway } from "@my-wife/gateway";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const store = new MemorySampleBudgetStore();
let runner: Runner;
let front: ReturnType<typeof gateway>;

beforeAll(async () => {
  runner = await startAll(config, {
    ephemeralPorts: true,
    budget: {
      store,
      now: () => NOW,
      readSettings: async () => ({}),
      readReceipt: async () => ({
        bankTransactionRef: "FT-1",
        bankAccountHint: "MAIN",
        direction: "out",
        amountVnd: 80_000,
        occurredAt: NOW.toISOString(),
        memo: "x",
        counterparty: null,
      }),
    },
    notify: { now: () => NOW },
  });
  front = gateway(
    config,
    {},
    {
      upstreams: { ...runner.urls },
      fetch: (async (url: string, init?: RequestInit) =>
        url.endsWith("/sessions/verify")
          ? new Response(JSON.stringify({ ok: true, data: { user: { id: "u1" } } }))
          : fetch(url, init)) as typeof fetch,
    },
  );
});
afterAll(async () => {
  await front?.close();
  await runner?.stop();
});

const event = (type: string, payload: object) =>
  ({
    id: `ev-${type}`,
    type,
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;
const call = (method: "GET" | "POST", url: string, payload?: object) =>
  front.inject({ method, url, headers: { cookie: "mw_session=s" }, payload });

describe("answering a budget question from the web inbox", () => {
  it("books the expense in the chosen category and closes the anomaly", async () => {
    await runner.publish(
      event("onboarding.step_completed", { step: "qa_templates", skipped: true }),
    );
    (await store.find("u1"))!.cycle.state = "running";
    await runner.publish(
      event("receipt.unknown", { receiptId: "r1", templateFingerprint: "f", sender: "bank" }),
    );

    const inbox = (await call("GET", "/api/notify/inbox")).json() as {
      data: { items: { question: { id: string; options: { value: string }[] } | null }[] };
    };
    const question = inbox.data.items.find((i) => i.question)!.question!;
    const chosen = question.options[0]!.value;

    const res = await call("POST", "/api/notify/questions/answer", {
      questionId: question.id,
      value: chosen,
    });
    expect(res.statusCode).toBe(200);
    expect(AnswerQuestionResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { state: "answered", accepted: true },
    });

    const record = (await store.find("u1"))!;
    expect(record.transactions).toMatchObject([
      { receiptId: "r1", amountVnd: 80_000, categoryId: chosen },
    ]);
    expect(record.anomalies.every((a) => a.state === "resolved")).toBe(true);
  });
});
