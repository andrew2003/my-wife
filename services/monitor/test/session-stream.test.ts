import { afterAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, jetstreamName, subject } from "@my-wife/service-kit";
import { startSessionConsumer } from "../src/session-stream";

const url = process.env.NATS_URL;
const prefix = `t1054_${process.pid}_${Date.now()}`;
const event = (n: number, type: string, payload: object): EventEnvelope =>
  ({
    id: `e${n}`,
    type,
    occurredAt: "2026-11-26T03:00:00.000Z",
    userId: "u1",
    schemaVersion: 1,
    payload: { sessionId: "s1", taskId: "t1", ...payload },
  }) as EventEnvelope;

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("session events (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;

  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    for (const base of ["SESSIONS", "MONITOR_SESSIONS_DEAD"]) {
      await jsm.streams.delete(jetstreamName(base, prefix)).catch(() => undefined);
    }
    await nats.drain();
  });

  it("delivers the events in order, also those published while monitor was down", async () => {
    nats = await connectNats(url!, "monitor-test");
    const seen: string[] = [];
    const start = () =>
      startSessionConsumer({
        nats,
        prefix,
        handle: async (e) => void seen.push(e.type),
        log: { warn: () => {}, error: () => {} },
      });
    await (await start()).stop();
    const at = "2026-11-26T03:00:00.000Z";
    for (const e of [
      event(1, "session.started", { startedAt: at }),
      event(2, "session.paused", { pausedAt: at, resumeBy: at }),
      event(3, "session.ended", { endedAt: at }),
    ]) {
      nats.publish(subject(prefix, e.type), JSON.stringify(e));
    }
    await nats.flush();
    const consumer = await start();
    const deadline = Date.now() + 8_000;
    while (seen.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await consumer.stop();
    expect(seen).toEqual(["session.started", "session.paused", "session.ended"]);
  });
});
