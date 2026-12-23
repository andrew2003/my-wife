import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { connectNats, jetstreamName, subject } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import { InMemoryFaultStore } from "../src/fault";
import { createReasonDrainCheck, startFaultConsumer } from "../src/fault-stream";

const url = process.env.NATS_URL;
const prefix = `t1061_${process.pid}_${Date.now()}`;
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const AT = "2026-11-26T03:00:00.000Z";
const ENDED_AT = "2026-11-26T03:05:00.000Z";
const envelope = (id: string, type: string, payload: object) =>
  JSON.stringify({ id, type, userId: USER, occurredAt: AT, schemaVersion: 1, payload });

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("fault events from monitor (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;

  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    for (const base of ["FAULTS", "RULES_FAULTS_DEAD"]) {
      await jsm.streams.delete(jetstreamName(base, prefix)).catch(() => undefined);
    }
    await nats.drain();
  });

  it("records a fault and its reason, also when published while rules was down", async () => {
    nats = await connectNats(url!, "rules-test");
    const faultStore = new InMemoryFaultStore();
    const app = await createApp(config, { faultStore, now: () => new Date(AT) });
    const start = () =>
      startFaultConsumer({ nats, prefix, app, log: { warn: () => {}, error: () => {} } });
    await (await start()).stop();
    nats.publish(
      subject(prefix, "fault.detected"),
      envelope("e1", "fault.detected", {
        signalRef: "heartbeat_lost-s1",
        type: "camera_off",
        occurredAt: AT,
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      }),
    );
    nats.publish(
      subject(prefix, "reason.given"),
      envelope("e2", "reason.given", {
        ticketId: "66666666-6666-4666-8666-666666666666",
        signalRef: "heartbeat_lost-s1",
        kind: "restroom",
        givenAt: AT,
      }),
    );
    nats.publish(
      subject(prefix, "fault.signal_ended"),
      envelope("e3", "fault.signal_ended", { signalRef: "heartbeat_lost-s1", endedAt: ENDED_AT }),
    );
    await nats.flush();
    const drained = createReasonDrainCheck(nats, prefix);
    // Both events wait for the consumer: neither has been read.
    expect(await drained(new Date(Date.now() + 60_000))).toBe(false);
    // Nothing was published before an hour ago.
    expect(await drained(new Date(Date.now() - 3_600_000))).toBe(true);
    const consumer = await start();
    const faults = async () => {
      const res = await app.inject({ url: "/faults", headers: { "x-user-id": USER } });
      return JSON.stringify(res.json());
    };
    const deadline = Date.now() + 8_000;
    while (!(await faults()).includes('"recorded"') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const listed = await faults();
    while (!(await drained(new Date(Date.now() + 60_000))) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(await drained(new Date(Date.now() + 60_000))).toBe(true);
    await consumer.stop();
    await app.close();
    expect(listed).toContain('"recorded"');
    expect(listed).toContain("heartbeat_lost-s1");
    expect(faultStore.findBySignal(USER, "heartbeat_lost-s1")).toMatchObject({
      signalEnd: ENDED_AT,
    });
  });

  it("starts the silence limit at the delivery monitor publishes (ADR 0147)", async () => {
    nats ??= await connectNats(url!, "rules-test");
    const faultStore = new InMemoryFaultStore();
    const app = await createApp(config, { faultStore, now: () => new Date(AT) });
    const consumer = await startFaultConsumer({
      nats,
      prefix,
      app,
      log: { warn: () => {}, error: () => {} },
    });
    nats.publish(
      subject(prefix, "fault.detected"),
      envelope("e4", "fault.detected", {
        signalRef: "no_face-s2",
        type: "no_face",
        occurredAt: AT,
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      }),
    );
    nats.publish(
      subject(prefix, "urgent.sent"),
      envelope("e5", "urgent.sent", {
        ticketId: "66666666-6666-4666-8666-666666666666",
        signalRef: "no_face-s2",
        channel: "web",
      }),
    );
    const deadline = Date.now() + 8_000;
    const asked = () => faultStore.findBySignal(USER, "no_face-s2")?.askedAt;
    while (!asked() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await consumer.stop();
    await app.close();
    expect(asked()).toBe(AT);
  });
});
