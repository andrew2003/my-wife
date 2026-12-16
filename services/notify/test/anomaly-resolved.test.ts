import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import { createApp } from "../src/app";
import { runAnomalyResolvedConsumer } from "../src/consumer";
import type { PublishedEvent } from "../src/channels/channel-service";
import { InMemoryQuestionStore, QuestionService } from "../src/questions/question-service";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const clock = new SimClock("2026-11-02T00:00:00.000Z");

const envelope = (type: string, payload: unknown, userId = "u1"): EventEnvelope =>
  ({
    id: `evt-${type}`,
    occurredAt: clock.now().toISOString(),
    userId,
    schemaVersion: EVENT_SCHEMA_VERSION,
    type,
    payload,
  }) as unknown as EventEnvelope;

const resolved = (anomalyId: string, userId = "u1") =>
  envelope("anomaly.resolved", { anomalyId, resolution: "category:food" }, userId);

async function setup() {
  const store = new InMemoryQuestionStore();
  const published: PublishedEvent[] = [];
  const questions = new QuestionService({
    store,
    clock,
    defaultLocale: "en",
    publish: async (e) => void published.push(e),
    deliver: async () => undefined,
  });
  for (const id of ["a1", "a2"]) {
    await questions.handleEvent(
      envelope("ask.budget_category", {
        questionId: `q-${id}`,
        kind: "budget_category",
        subjectRef: `anomaly:${id}`,
        options: [{ value: "food", labelKey: "Food" }],
        expiresAt: "2026-11-03T00:00:00.000Z",
        params: {},
      }),
    );
  }
  const app = await createApp(config, { questionStore: store });
  const state = (id: string) => store.get(`q-${id}`)!.question.state;
  return { app, questions, published, state };
}

describe("anomaly.resolved closes the pending chat question (#870)", () => {
  it("cancels the question of that anomaly only, so a later tap is refused", async () => {
    const s = await setup();
    await s.app.onAnomalyResolved(resolved("a1"));
    expect(s.state("a1")).toBe("cancelled");
    expect(s.state("a2")).toBe("delivered");
    expect(await s.questions.answer("u1", "q-a1", "food", "chat")).toBe(false);
    expect(s.published).toEqual([]);
  });

  it("leaves another user's question alone", async () => {
    const s = await setup();
    await s.app.onAnomalyResolved(resolved("a1", "u2"));
    expect(s.state("a1")).toBe("delivered");
  });

  it("keeps an answered question answered", async () => {
    const s = await setup();
    await s.questions.answer("u1", "q-a1", "food", "chat");
    await s.app.onAnomalyResolved(resolved("a1"));
    expect(s.state("a1")).toBe("answered");
  });

  it("consumes the prefixed subject and drops invalid messages", async () => {
    const s = await setup();
    const seen: string[] = [];
    const messages = ["not json", JSON.stringify({ type: "anomaly.resolved" })];
    messages.push(JSON.stringify(resolved("a1")));
    await runAnomalyResolvedConsumer({
      nats: {
        subscribe(subject) {
          seen.push(subject);
          return (async function* () {
            for (const m of messages) yield { string: () => m };
          })();
        },
      },
      prefix: "branch",
      handler: s.app.onAnomalyResolved,
      log: { warn: () => undefined, error: () => undefined },
    });
    expect(seen).toEqual(["branch.anomaly.resolved"]);
    expect(s.state("a1")).toBe("cancelled");
  });
});
