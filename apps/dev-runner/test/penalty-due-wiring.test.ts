import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { InMemoryPenaltyStore } from "@my-wife/rules";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "0190a0a0-0000-7000-8000-0000000000f3";
const PENALTY = "88888888-8888-4888-8888-888888888888";
const DUE_SINCE = "2026-10-30T02:00:00.000Z";
const DUE_DATE = "2026-11-08T17:30:00.000Z";
const penaltyStore = new InMemoryPenaltyStore();
let runner: Runner;

beforeAll(async () => {
  runner = await startAll(config, {
    ephemeralPorts: true,
    rules: { penaltyStore },
    notify: { collectActionItems: true },
  });
});
afterAll(async () => {
  await runner?.stop();
});

it("opens a penalty_due item at the time of penalty.issued (#1549)", async () => {
  penaltyStore.insertOnce(
    USER,
    {
      id: PENALTY,
      source: "monitoring",
      amountVnd: 50_000,
      status: "due",
      dueDate: DUE_DATE,
      transferCode: "PHAT1",
      sourceKey: "week:1",
      auditRefs: [],
      issuedAt: DUE_SINCE,
      contractId: null,
    },
    { id: "a1", penaltyId: PENALTY, action: "penalty.created", at: DUE_SINCE, detail: {} },
  );
  await runner.publish({
    id: `penalty-issued-${PENALTY}`,
    type: "penalty.issued",
    userId: USER,
    occurredAt: DUE_SINCE,
    schemaVersion: 1,
    payload: {
      penaltyId: PENALTY,
      source: "monitoring",
      amountVnd: 50_000,
      transferCode: "PHAT1",
      dueDate: DUE_DATE,
    },
  } as unknown as EventEnvelope);
  const res = await fetch(`${runner.urls.notify}/action-items`, {
    headers: { "x-user-id": USER },
  });
  const body = (await res.json()) as { data: { items: { ref: string; openedAt: string }[] } };
  expect(body.data.items).toMatchObject([{ ref: PENALTY, openedAt: DUE_SINCE }]);
});
