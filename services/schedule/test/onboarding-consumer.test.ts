/** The bus side of the starter timetable: an outage does not lose the event (#1397). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, jetstreamName, subject, type RedeliveryPolicy } from "@my-wife/service-kit";
import { createApp } from "../src/index";
import { startOnboardingConsumer } from "../src/onboarding-consumer";
import {
  createPersistentTimetableRows,
  type TimetableBackend,
  type TimetableState,
} from "../src/timetable-persistence";

const policy: RedeliveryPolicy = { ackWaitMs: 5_000, maxDeliveries: 20, backoffMs: [20] };
const log = { warn: () => {}, error: () => {} };

const event = (step = "qa_templates"): string =>
  JSON.stringify({
    id: "0190a0a0-0000-7000-8000-0000000000aa",
    type: "onboarding.step_completed",
    schemaVersion: 1,
    occurredAt: "2026-12-17T01:00:00.000Z",
    userId: "u1",
    payload: { step, skipped: true },
  });

/** Just enough of JetStream for the consumer, so its behaviour is checked without a server. */
function fakeBus(prefix: string) {
  type Item = { seq: number; data: string; deliveries: number };
  const streams = new Map<string, string[]>();
  const consumers: Array<{ stream: string; durable_name?: string; filter_subject?: string }> = [];
  const dead: Array<{ subject: string; data: string }> = [];
  const acked: number[] = [];
  const queue: Item[] = [];
  let seq = 0;
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (item: Item) => {
    queue.push(item);
    wake?.();
  };
  const message = (item: Item) => ({
    subject: subject(prefix, "onboarding.step_completed"),
    data: new TextEncoder().encode(item.data),
    string: () => item.data,
    info: { deliveryCount: ++item.deliveries, streamSequence: item.seq },
    ack: () => void acked.push(item.seq),
    nak: () => void setTimeout(() => push(item), 1),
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
        add: async (stream: string, c: object) => void consumers.push({ stream, ...c }),
      },
    }),
    jetstream: () => ({
      consumers: { get: async () => ({ consume }) },
      publish: async (to: string, data: Uint8Array) =>
        void dead.push({ subject: to, data: new TextDecoder().decode(data) }),
    }),
  } as unknown as Parameters<typeof startOnboardingConsumer>[0]["nats"];
  const store = (data: string) => push({ seq: ++seq, data, deliveries: 0 });
  return { nats, store, streams, consumers, dead, acked };
}

/** Durable rows whose database fails the first `loads` reads and `saves` writes. */
function flakyBackend(outage: { loads?: number; saves?: number }) {
  const left = { loads: 0, saves: 0, ...outage };
  const saved: TimetableState["rows"] = [];
  let commits = 0;
  const backend: TimetableBackend = {
    load: async () => {
      if (left.loads-- > 0) throw new Error("connection refused");
      return { rows: structuredClone(saved), removed: [], daysOff: [] };
    },
    save: async (_userId, writes) => {
      if (left.saves-- > 0) throw new Error("connection refused");
      commits++;
      for (const w of writes) if (w.type === "saveRow") saved.push(structuredClone(w.entry));
    },
  };
  return { backend, saved, commits: () => commits, left };
}

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

async function start(
  bus: ReturnType<typeof fakeBus>,
  handler: (e: EventEnvelope) => Promise<void>,
) {
  const consumer = await startOnboardingConsumer({
    nats: bus.nats,
    prefix: "p",
    handler,
    log,
    policy,
  });
  stops.push(() => consumer.stop());
}

/** The service over flaky rows; `settingsFailures` reads of identity fail first. */
function service(backend: TimetableBackend, settingsFailures = 0) {
  let failures = settingsFailures;
  return createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    ...createPersistentTimetableRows(backend),
    // Like production: the lenient reader answers {} and the strict one throws.
    readSettings: async () => (failures > 0 ? {} : { "routine.wake.time": "07:15" }),
    readJobSettings: async () => {
      if (failures-- > 0) throw new Error("schedule.settings_unavailable");
      return { "routine.wake.time": "07:15" };
    },
    now: () => new Date("2026-12-17T01:00:00.000Z"),
  });
}

describe("the starter timetable after a database outage", () => {
  it.each([
    ["the rows cannot be loaded", { loads: 3 }, 0],
    ["the rows cannot be saved", { saves: 3 }, 0],
    ["identity cannot read the settings", {}, 3],
  ])("is seeded once after recovery when %s", async (_name, outage, settingsFailures) => {
    const db = flakyBackend(outage);
    const bus = fakeBus("p");
    await start(bus, service(db.backend, settingsFailures).onOnboardingStepCompleted);
    bus.store(event());
    bus.store(event());
    await vi.waitFor(() => expect(bus.acked.sort()).toEqual([1, 2]));
    expect(db.commits()).toBe(1);
    expect(db.saved).toHaveLength(10);
    // The user's answer, not the registry default.
    expect(db.saved[0]!.row.start).toBe("07:15");
    expect(bus.dead).toEqual([]);
  });
});

describe("the onboarding consumer", () => {
  it("keeps and reads the event under the prefix", async () => {
    const bus = fakeBus("p");
    await start(bus, async () => {});
    const stream = jetstreamName("ONBOARDING_STEPS", "p");
    expect(bus.streams.get(stream)).toEqual(["p.onboarding.step_completed"]);
    expect(bus.streams.get(jetstreamName("SCHEDULE_REPLIES_DEAD", "p"))).toEqual([
      "p.dead.schedule.>",
    ]);
    expect(bus.consumers).toMatchObject([
      {
        stream,
        durable_name: "schedule-onboarding",
        filter_subject: "p.onboarding.step_completed",
      },
    ]);
  });

  it("sets an unreadable or invalid message aside without calling the handler", async () => {
    const bus = fakeBus("p");
    const handler = vi.fn(async (_e: EventEnvelope) => {});
    await start(bus, handler);
    bus.store("not json");
    bus.store("{}");
    bus.store(event());
    await vi.waitFor(() => expect(bus.acked).toEqual([1, 2, 3]));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(bus.dead.map((d) => d.subject)).toEqual([
      "p.dead.schedule.onboarding",
      "p.dead.schedule.onboarding",
    ]);
  });
});

const url = process.env.NATS_URL;

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("the onboarding consumer on NATS", () => {
  it("retries an event published while schedule was away until the database is back", async () => {
    const prefix = `t1397-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const nats = await connectNats(url!, "schedule-test");
    const jsm = await nats.jetstreamManager();
    stops.push(async () => {
      for (const base of ["ONBOARDING_STEPS", "SCHEDULE_REPLIES_DEAD"]) {
        await jsm.streams.delete(jetstreamName(base, prefix)).catch(() => false);
      }
      await nats.close();
    });
    const db = flakyBackend({ saves: 2 });
    const app = service(db.backend);
    const run = () =>
      startOnboardingConsumer({
        nats,
        prefix,
        handler: app.onOnboardingStepCompleted,
        log,
        policy,
      });
    await (await run()).stop();
    // A plain publish, as identity does it.
    nats.publish(subject(prefix, "onboarding.step_completed"), event());
    await nats.flush();
    const consumer = await run();
    stops.push(() => consumer.stop());
    await vi.waitFor(() => expect(db.commits()).toBe(1), { timeout: 5_000 });
    expect(db.saved).toHaveLength(10);
  });
});
