import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createOnboardingHandler, MemorySampleBudgetStore } from "@my-wife/budget";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-11-16T01:00:00Z");
const headers = { "content-type": "application/json", "x-user-id": "u1" };
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("signing a cycle in the dev runner", () => {
  it("stores nothing while an account is unconfirmed, then signs and approves in one step", async () => {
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
    runner = await startAll(config, {
      ephemeralPorts: true,
      budget: { store, now: () => NOW },
      rules: { now: () => NOW },
      identity: { now: () => NOW },
    });
    const sign = async () => {
      const res = await fetch(`${runner!.urls.rules}/contracts/sign`, {
        method: "POST",
        headers,
        body: JSON.stringify({ cycleId: record.cycle.id }),
      });
      return { status: res.status, body: await res.json() };
    };

    const refused = await sign();
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error.code).toBe("budget.account_unconfirmed");
    const status = await fetch(
      `${runner.urls.rules}/internal/signed-terms?cycleId=${record.cycle.id}`,
      {
        headers: { "x-user-id": "u1" },
      },
    );
    expect((await status.json()).data).toBeNull();

    for (const account of record.accounts) account.emailNotificationsConfirmed = true;
    expect((await sign()).status).toBe(200);
    expect((await store.find("u1"))!.cycle.state).toBe("awaiting_funds");
  });
});
