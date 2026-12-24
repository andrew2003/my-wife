import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { startNotifyConsumer, type JetStreamNats } from "../src/consumer";
import { InMemoryQuestionStore } from "../src/questions/question-service";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "u1";

const envelope = (type: string, payload: unknown): EventEnvelope =>
  ({
    id: `evt-${type}`,
    occurredAt: "2026-11-02T00:00:00.000Z",
    userId: USER,
    schemaVersion: EVENT_SCHEMA_VERSION,
    type,
    payload,
  }) as unknown as EventEnvelope;

const ask = envelope("ask.budget_category", {
  questionId: "q1",
  kind: "budget_category",
  subjectRef: "anomaly:a1",
  options: [{ value: "food", labelKey: "Food" }],
  expiresAt: "2026-11-03T00:00:00.000Z",
  params: {},
});
const resolved = envelope("anomaly.resolved", { anomalyId: "a1", resolution: "category:food" });

type Inbox = { items: { question: { id: string; state: string } | null }[] };
async function inbox(app: Awaited<ReturnType<typeof createApp>>): Promise<Inbox> {
  const res = await app.inject({ url: "/inbox", headers: { "x-user-id": USER } });
  return (res.json() as { data: Inbox }).data;
}

describe("ask.* events (#880)", () => {
  it("creates the question and lists it in the inbox", async () => {
    const app = await createApp(config);
    await app.onAsk(ask);
    expect((await inbox(app)).items.map((i) => i.question)).toMatchObject([
      // No chat channel is wired here, so the question stays answerable from the web only.
      { id: "q1", state: "delivered_inbox_only" },
    ]);
  });

  it("creates no duplicate on redelivery", async () => {
    const app = await createApp(config);
    await app.onAsk(ask);
    await app.onAsk(ask);
    expect((await inbox(app)).items).toHaveLength(1);
  });
});

type FakeMessage = { data: string; outcome: string[] };

function fakeNats(messages: FakeMessage[], opts: { streamExists?: boolean } = {}) {
  const calls = {
    streams: [] as { name: string; subjects: string[] }[],
    updated: [] as string[],
    consumers: [] as { stream: string; config: Record<string, unknown> }[],
  };
  const nats: JetStreamNats = {
    jetstreamManager: async () => ({
      streams: {
        add: async (cfg) => {
          if (opts.streamExists) throw new Error("stream name already in use");
          calls.streams.push(cfg as { name: string; subjects: string[] });
        },
        update: async (name) => void calls.updated.push(name),
      },
      consumers: {
        add: async (stream, cfg) =>
          void calls.consumers.push({ stream, config: cfg as Record<string, unknown> }),
      },
    }),
    jetstream: () => ({
      consumers: {
        get: async () => ({
          consume: async () => ({
            stop: () => undefined,
            async *[Symbol.asyncIterator]() {
              for (const m of messages) {
                yield {
                  string: () => m.data,
                  ack: () => void m.outcome.push("ack"),
                  nak: () => void m.outcome.push("nak"),
                  term: () => void m.outcome.push("term"),
                };
              }
            },
          }),
        }),
      },
    }),
  };
  return { nats, calls };
}

const message = (data: unknown): FakeMessage => ({
  data: typeof data === "string" ? data : JSON.stringify(data),
  outcome: [],
});
const log = { warn: () => undefined, error: () => undefined };

describe("durable JetStream consumer (#880)", () => {
  it("binds a durable explicit-ack consumer on a stream of the prefixed subjects", async () => {
    const { nats, calls } = fakeNats([]);
    const handlers = {
      onAsk: vi.fn(),
      onAnomalyResolved: vi.fn(),
      onPenaltyIssued: async () => {},
      onScheduleNotice: vi.fn(),
      onUserUpdated: vi.fn(),
    };
    await (
      await startNotifyConsumer({ nats, prefix: "feat/x.y", handlers, log })
    ).done;
    expect(calls.streams).toMatchObject([
      {
        subjects: [
          "feat/x.y.ask.*",
          "feat/x.y.penalty.issued",
          "feat/x.y.anomaly.resolved",
          "feat/x.y.routine.reminder_due",
          "feat/x.y.review.ready",
          "feat/x.y.user.updated",
        ],
      },
    ]);
    expect(calls.streams[0]!.name).not.toMatch(/[.*>/\s]/);
    expect(calls.consumers).toMatchObject([
      {
        stream: calls.streams[0]!.name,
        config: { durable_name: "notify", ack_policy: "explicit", deliver_policy: "all" },
      },
    ]);
  });

  it("updates a stream that already exists with another configuration", async () => {
    const { nats, calls } = fakeNats([], { streamExists: true });
    const handlers = {
      onAsk: vi.fn(),
      onAnomalyResolved: vi.fn(),
      onPenaltyIssued: async () => {},
      onScheduleNotice: vi.fn(),
      onUserUpdated: vi.fn(),
    };
    await (
      await startNotifyConsumer({ nats, prefix: "", handlers, log })
    ).done;
    expect(calls.updated).toEqual(["NOTIFY_EVENTS"]);
  });

  it("asks, then closes, acking each; a redelivered ask adds nothing", async () => {
    const store = new InMemoryQuestionStore();
    const app = await createApp(config, { questionStore: store });
    const messages = [message(ask), message(ask), message(resolved)];
    const { nats } = fakeNats(messages);
    await (
      await startNotifyConsumer({ nats, prefix: "", handlers: app, log })
    ).done;
    expect(messages.map((m) => m.outcome)).toEqual([["ack"], ["ack"], ["ack"]]);
    expect((await inbox(app)).items).toHaveLength(1);
    expect(store.get("q1")!.question.state).toBe("cancelled");
  });

  it("terminates invalid messages and naks a failed one so it is redelivered", async () => {
    const messages = [
      message("not json"),
      message({ type: "ask.budget_category" }),
      message(envelope("week.closed", {})),
      message(ask),
    ];
    const { nats } = fakeNats(messages);
    const handlers = {
      onAsk: async () => {
        throw new Error("boom");
      },
      onAnomalyResolved: vi.fn(),
      onPenaltyIssued: async () => {},
      onScheduleNotice: vi.fn(),
      onUserUpdated: vi.fn(),
    };
    await (
      await startNotifyConsumer({ nats, prefix: "", handlers, log })
    ).done;
    expect(messages.map((m) => m.outcome)).toEqual([["term"], ["term"], ["term"], ["nak"]]);
  });
});
