import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "0190a0a0-0000-7000-8000-0000000000f2";
const QUESTION = "66666666-6666-4666-8666-666666666666";
const ANOMALY = "77777777-7777-4777-8777-777777777777";

let runner: Runner | undefined;
afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

const envelope = (type: string, payload: unknown) =>
  ({
    id: `evt-${type}`,
    type,
    userId: USER,
    occurredAt: "2026-11-02T00:00:00.000Z",
    schemaVersion: 1,
    payload,
  }) as unknown as EventEnvelope;

const ask = (type: string, kind: string) =>
  envelope(type, {
    questionId: QUESTION,
    kind,
    subjectRef: `anomaly:${ANOMALY}`,
    options: [{ value: "food", labelKey: "Food" }],
    expiresAt: "2026-11-03T00:00:00.000Z",
    params: {},
  });

async function questions() {
  const res = await fetch(`${runner!.urls.notify}/inbox`, { headers: { "x-user-id": USER } });
  const body = (await res.json()) as {
    data: { items: { question: { id: string; state: string } }[] };
  };
  return body.data.items.map((i) => i.question);
}

describe("chat questions in the dev runner (#880)", () => {
  it("creates one question per ask event and closes it on anomaly.resolved", async () => {
    runner = await startAll(config, { ephemeralPorts: true });
    await runner.publish(ask("ask.budget_category", "budget_category"));
    await runner.publish(ask("ask.budget_category", "budget_category"));
    expect(await questions()).toMatchObject([{ id: QUESTION, state: "delivered_inbox_only" }]);
    await runner.publish(
      envelope("anomaly.resolved", { anomalyId: ANOMALY, resolution: "category:food" }),
    );
    expect(await questions()).toMatchObject([{ id: QUESTION, state: "cancelled" }]);
  });

  it.each([
    ["ask.carry_over", "carry_over"],
    ["ask.routine_checkin", "routine_checkin"],
    ["ask.supervision_taper", "supervision_taper"],
  ])("routes %s to notify", async (type, kind) => {
    runner = await startAll(config, { ephemeralPorts: true });
    await runner.publish(ask(type, kind));
    expect(await questions()).toHaveLength(1);
  });
});
