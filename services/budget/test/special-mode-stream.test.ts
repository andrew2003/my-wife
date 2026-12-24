/** MW-644: budget reads special-mode periods from the stream `rules` owns. */
import { afterAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, ensureStream, jetstreamName, subject } from "@my-wife/service-kit";
import { ensureReceiptStreams, deadReceiptStream, receiptStream } from "../src/receipt-stream";
import { startSpecialModeConsumer } from "../src/special-mode-stream";

const url = process.env.NATS_URL;

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("durable special-mode periods (NATS JetStream)", () => {
  const prefix = `mw644_${process.pid}_${Date.now()}`;
  const stream = jetstreamName("RULES_EVENTS", prefix);

  afterAll(async () => {
    const nats = await connectNats(url!, "budget-test-cleanup");
    const jsm = await nats.jetstreamManager();
    for (const name of [stream, receiptStream(prefix), deadReceiptStream(prefix)]) {
      await jsm.streams.delete(name).catch(() => undefined);
    }
    await nats.drain();
  });

  it("delivers a period published before budget ever consumed", async () => {
    const nats = await connectNats(url!, "budget-test");
    await ensureStream(nats, {
      name: stream,
      subjects: [subject(prefix, "special_mode.started")],
    });
    await ensureReceiptStreams(nats, prefix);
    const event = {
      id: "special-mode-started-p1",
      type: "special_mode.started",
      occurredAt: "2026-03-04T03:00:00.000Z",
      userId: "u1",
      schemaVersion: 1,
      payload: {
        periodId: "p1",
        kind: "sick",
        from: "2026-03-03T17:00:00.000Z",
        to: "2026-03-04T17:00:00.000Z",
        retroactive: false,
      },
    };
    nats.publish(subject(prefix, event.type), JSON.stringify(event));
    await nats.flush();

    let deliver: (e: EventEnvelope) => void;
    const delivered = new Promise<EventEnvelope>((resolve) => (deliver = resolve));
    const consumer = await startSpecialModeConsumer({
      nats,
      prefix,
      handler: async (e) => deliver(e),
      log: { warn: () => {}, error: () => {} },
    });
    expect(await delivered).toMatchObject({ userId: "u1", payload: { periodId: "p1" } });
    await consumer.stop();
    await nats.drain();
  });
});
