/** The bus side of a check-in button: no tap is lost (#1720, #1727). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENT_SCHEMA_VERSION, type EventEnvelope } from "@my-wife/contracts";
import { connectNats, jetstreamName, subject, type RedeliveryPolicy } from "@my-wife/service-kit";
import { createReplyDrainCheck, startReplyConsumer } from "../src/reply-consumer";

const url = process.env.NATS_URL;
const policy: RedeliveryPolicy = { ackWaitMs: 5_000, maxDeliveries: 3, backoffMs: [50] };
const log = { warn: () => {}, error: () => {} };

const reply = (id: string) =>
  JSON.stringify({
    id,
    type: "notify.reply_received",
    occurredAt: "2026-11-23T04:31:00.000Z",
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload: {
      questionId: "checkin.lunch.2026-11-23.0123456789abcdef",
      sourceService: "schedule",
      kind: "routine_checkin",
      value: "done",
      answeredAt: "2026-11-23T04:31:00.000Z",
      via: "chat",
    },
  });

describe.skipIf(!url)("the reply consumer", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function bus() {
    const prefix = `t1727-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const nats = await connectNats(url!, "schedule-test");
    const jsm = await nats.jetstreamManager();
    cleanups.push(async () => {
      for (const base of ["NOTIFY_REPLIES", "SCHEDULE_REPLIES_DEAD"]) {
        await jsm.streams.delete(jetstreamName(base, prefix)).catch(() => false);
      }
      await nats.close();
    });
    const publish = async (body: string) => {
      nats.publish(subject(prefix, "notify.reply_received"), body);
      await nats.flush();
    };
    const start = async (handler: (e: EventEnvelope) => Promise<void>) => {
      const consumer = await startReplyConsumer({ nats, prefix, handler, log, policy });
      cleanups.push(() => consumer.stop());
      return consumer;
    };
    const dead = () =>
      jsm.streams
        .info(jetstreamName("SCHEDULE_REPLIES_DEAD", prefix))
        .then((i) => i.state.messages);
    return { nats, prefix, publish, start, dead };
  }

  it("takes a tap published while schedule was away", async () => {
    const b = await bus();
    const first = await b.start(async () => {});
    await first.stop();
    await b.publish(reply("r1"));
    const drained = createReplyDrainCheck(b.nats, b.prefix);
    expect(await drained(new Date(Date.now() + 1_000))).toBe(false);
    const handler = vi.fn(async (_e: EventEnvelope) => {});
    await b.start(handler);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0].id).toBe("r1");
    await vi.waitFor(async () => expect(await drained(new Date(Date.now() + 1_000))).toBe(true));
  });

  it("tries a failed tap again, since a lost one would raise a fault", async () => {
    const b = await bus();
    const handler = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(undefined);
    await b.start(handler);
    await b.publish(reply("r1"));
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    expect(await b.dead()).toBe(0);
  });

  it("sets a tap aside after its last try, and an invalid event at once", async () => {
    const b = await bus();
    const handler = vi.fn().mockRejectedValue(new Error("down"));
    await b.start(handler);
    await b.publish("not json");
    await b.publish(reply("r1"));
    await vi.waitFor(async () => expect(await b.dead()).toBe(2), { timeout: 5_000 });
    expect(handler).toHaveBeenCalledTimes(policy.maxDeliveries);
  });

  it("cannot say it is drained before it has a consumer", async () => {
    const b = await bus();
    await expect(createReplyDrainCheck(b.nats, b.prefix)(new Date())).rejects.toThrow();
  });
});

describe("the drain check", () => {
  const upTo = new Date("2026-11-23T07:00:00.000Z");
  // [case, not delivered, not acknowledged, stored time of the oldest one, drained]
  it.each([
    ["nothing left", 0, 0, "2026-11-23T06:00:00.000Z", true],
    ["one not delivered yet", 1, 0, "2026-11-23T06:00:00.000Z", false],
    ["one being retried", 0, 1, "2026-11-23T07:00:00.000Z", false],
    ["only a later one", 1, 0, "2026-11-23T07:00:00.001Z", true],
  ])("%s", async (_name, pending, unacked, storedAt, drained) => {
    const getMessage = vi.fn(async () => ({ time: new Date(storedAt) }));
    const nats = {
      jetstreamManager: async () => ({
        consumers: {
          info: async () => ({
            num_pending: pending,
            num_ack_pending: unacked,
            ack_floor: { stream_seq: 4 },
          }),
        },
        streams: { getMessage },
      }),
    } as unknown as Parameters<typeof createReplyDrainCheck>[0];
    expect(await createReplyDrainCheck(nats, "p")(upTo)).toBe(drained);
    if (pending + unacked > 0) {
      expect(getMessage).toHaveBeenCalledWith(jetstreamName("NOTIFY_REPLIES", "p"), { seq: 5 });
    }
  });
});

/** Just enough of JetStream for the consumer, so its behaviour is checked without a server. */
function fakeBus(prefix: string) {
  const stored: Array<{ seq: number; data: string; deliveries: number }> = [];
  const streams = new Map<string, string[]>();
  const consumers: Array<{ stream: string; filter_subject?: string }> = [];
  const dead: Array<{ subject: string; data: string }> = [];
  const log: string[] = [];
  const queue: Array<(typeof stored)[number]> = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (item: (typeof stored)[number]) => {
    queue.push(item);
    wake?.();
  };
  const message = (item: (typeof stored)[number]) => ({
    subject: subject(prefix, "notify.reply_received"),
    data: new TextEncoder().encode(item.data),
    string: () => item.data,
    info: { deliveryCount: ++item.deliveries, streamSequence: item.seq },
    ack: () => void log.push(`ack ${item.seq}`),
    nak: () => {
      log.push(`nak ${item.seq}`);
      push(item);
    },
    working: () => {},
  });
  const consume = async () => ({
    close: async () => {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        const next = queue.shift();
        if (next) yield message(next);
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  });
  const nats = {
    jetstreamManager: async () => ({
      streams: {
        add: async (c: { name: string; subjects: string[] }) =>
          void streams.set(c.name, c.subjects),
      },
      consumers: {
        add: async (stream: string, c: { filter_subject?: string }) =>
          void consumers.push({ stream, ...c }),
      },
    }),
    jetstream: () => ({
      consumers: { get: async () => ({ consume }) },
      publish: async (to: string, data: Uint8Array) =>
        void dead.push({ subject: to, data: new TextDecoder().decode(data) }),
    }),
  } as unknown as Parameters<typeof startReplyConsumer>[0]["nats"];
  const store = (data: string) => {
    const item = { seq: stored.length + 1, data, deliveries: 0 };
    stored.push(item);
    push(item);
  };
  return { nats, store, streams, consumers, dead, log };
}

describe("the reply consumer on a stand-in bus", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  async function start(
    b: ReturnType<typeof fakeBus>,
    handler: (e: EventEnvelope) => Promise<void>,
    prefix = "p",
  ) {
    const consumer = await startReplyConsumer({ nats: b.nats, prefix, handler, log, policy });
    stops.push(() => consumer.stop());
  }

  it("keeps and reads the replies under the prefix", async () => {
    const b = fakeBus("p");
    await start(b, async () => {});
    const stream = jetstreamName("NOTIFY_REPLIES", "p");
    expect(b.streams.get(stream)).toEqual(["p.notify.reply_received"]);
    expect(b.streams.get(jetstreamName("SCHEDULE_REPLIES_DEAD", "p"))).toEqual([
      "p.dead.schedule.>",
    ]);
    expect(b.consumers).toMatchObject([{ stream, filter_subject: "p.notify.reply_received" }]);
  });

  it("delivers a reply stored before it started, and acknowledges only after success", async () => {
    const b = fakeBus("p");
    b.store(reply("r1"));
    let finish = () => {};
    const handler = vi.fn((_e: EventEnvelope) => new Promise<void>((r) => (finish = r)));
    await start(b, handler);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0].id).toBe("r1");
    expect(b.log).toEqual([]);
    finish();
    await vi.waitFor(() => expect(b.log).toEqual(["ack 1"]));
  });

  it("asks for a failed tap again before acknowledging it", async () => {
    const b = fakeBus("p");
    const handler = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(undefined);
    await start(b, handler);
    b.store(reply("r1"));
    await vi.waitFor(() => expect(b.log).toEqual(["nak 1", "ack 1"]));
    expect(handler).toHaveBeenCalledTimes(2);
    expect(b.dead).toEqual([]);
  });

  it("sets a tap aside after its last try", async () => {
    const b = fakeBus("p");
    const handler = vi.fn().mockRejectedValue(new Error("down"));
    await start(b, handler);
    b.store(reply("r1"));
    await vi.waitFor(() => expect(b.log).toEqual(["nak 1", "nak 1", "ack 1"]));
    expect(handler).toHaveBeenCalledTimes(policy.maxDeliveries);
    expect(b.dead).toEqual([{ subject: "p.dead.schedule.reply", data: reply("r1") }]);
  });

  it.each([
    ["not JSON", "not json"],
    ["not a reply event", JSON.stringify({ type: "notify.reply_received" })],
  ])("sets aside a message that is %s without handling it", async (_name, body) => {
    const b = fakeBus("p");
    const handler = vi.fn(async (_e: EventEnvelope) => {});
    await start(b, handler);
    b.store(body);
    await vi.waitFor(() => expect(b.log).toEqual(["ack 1"]));
    expect(b.dead).toEqual([{ subject: "p.dead.schedule.reply", data: body }]);
    expect(handler).not.toHaveBeenCalled();
  });
});
