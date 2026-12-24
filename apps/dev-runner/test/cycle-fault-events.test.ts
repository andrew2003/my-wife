import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createMemoryTicketStore } from "@my-wife/monitor";
import { startAll, type Runner } from "../src/runner";

const USER = "0190a0a0-0000-7000-8000-0000000000f1";
const CYCLE = "22222222-2222-4222-8222-222222222222";
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

function envelope(type: string, id: string, payload: Record<string, unknown>): EventEnvelope {
  return {
    id,
    type,
    userId: USER,
    occurredAt: "2026-11-02T00:00:00.000Z",
    schemaVersion: 1,
    payload,
  } as EventEnvelope;
}

describe("cycle and fault events in the dev runner", () => {
  it("delivers cycle.opened to rules, which then requires a contract", async () => {
    const delivered: string[] = [];
    runner = await startAll(config, {
      ephemeralPorts: true,
      // The cycle below starts on 2026-11-02; keep the clock inside it instead of reading today.
      rules: { now: () => new Date("2026-11-02T01:00:00.000Z") },
      onDelivered: (service, e) => void delivered.push(`${service}:${e.type}`),
    });
    await runner.publish(
      envelope("cycle.opened", "44444444-4444-4444-8444-444444444444", {
        cycleId: CYCLE,
        sequence: 1,
        firstDay: "2026-11-02",
      }),
    );
    expect(delivered).toContain("rules:cycle.opened");
    const res = await fetch(`${runner.urls.rules}/contracts/status`, {
      headers: { "x-user-id": USER },
    });
    const body = (await res.json()) as { data: { cycleId: string; contractRequired: boolean } };
    expect(body.data).toMatchObject({ cycleId: CYCLE, contractRequired: true });
  });

  it("delivers fault.detected to rules", async () => {
    const delivered: string[] = [];
    runner = await startAll(config, {
      ephemeralPorts: true,
      onDelivered: (service, e) => void delivered.push(`${service}:${e.type}`),
    });
    await runner.publish(
      envelope("fault.detected", "55555555-5555-4555-8555-555555555555", {
        signalRef: "sig-1",
        type: "wake_late",
        occurredAt: "2026-11-02T01:00:00.000Z",
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      }),
    );
    expect(delivered).toContain("rules:fault.detected");
  });

  it("delivers a monitor ticket to rules: fault at open, then the reason scores it", async () => {
    const delivered: string[] = [];
    const start = new Date("2026-11-26T03:00:00.000Z");
    let nowMs = start.getTime();
    const tickets = createMemoryTicketStore();
    runner = await startAll(config, {
      ephemeralPorts: true,
      monitor: {
        now: () => new Date(nowMs),
        sendUrgent: async () => undefined,
        state: { tickets },
      },
      rules: { now: () => new Date(nowMs) },
      onDelivered: (service, e) => void delivered.push(`${service}:${e.type}`),
    });
    const json = { "content-type": "application/json", "x-user-id": USER };
    await fetch(`${runner.urls.monitor}/sessions/start`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ taskId: "t1", profile: "camera", deviceId: "d" }),
    });
    nowMs += 120_000;
    await runner.runGapCheck(new Date(nowMs));
    expect(delivered).toContain("rules:fault.detected");
    const faults = async () =>
      (
        (await (await fetch(`${runner!.urls.rules}/faults`, { headers: json })).json()) as {
          data: { faults: { type: string; status: string; reasonRef: string | null }[] };
        }
      ).data.faults;
    expect(await faults()).toMatchObject([{ type: "camera_off", status: "pending_reason" }]);

    const ticketId = tickets.all()[0]!.id;
    nowMs += 30_000;
    const answered = await fetch(`${runner.urls.monitor}/reasons`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ ticketId, kind: "restroom" }),
    });
    expect(answered.status).toBe(200);
    expect(delivered).toContain("rules:reason.given");
    expect(await faults()).toMatchObject([
      { type: "camera_off", status: "recorded", reasonRef: ticketId },
    ]);
  });

  it("waives a fault in rules when schedule activates a retroactive sick day", async () => {
    const delivered: string[] = [];
    const now = () => new Date("2026-12-12T02:00:00.000Z");
    runner = await startAll(config, {
      ephemeralPorts: true,
      schedule: { now },
      rules: { now },
      onDelivered: (service, e) => void delivered.push(`${service}:${e.type}`),
    });
    await runner.publish(
      envelope("fault.detected", "66666666-6666-4666-8666-666666666666", {
        signalRef: "sig-sick",
        type: "camera_off",
        occurredAt: "2026-12-11T05:00:00.000Z",
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      }),
    );
    const json = { "content-type": "application/json", "x-user-id": USER };
    const res = await fetch(`${runner.urls.schedule}/special-modes`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        kind: "sick",
        fromDay: "2026-12-11",
        toDay: "2026-12-11",
        reason: "fever",
      }),
    });
    expect(res.status).toBe(201);
    expect(delivered).toContain("rules:special_mode.started");
    expect(delivered).toContain("budget:special_mode.started");
    const faults = (await (
      await fetch(`${runner.urls.rules}/faults`, { headers: json })
    ).json()) as { data: { faults: unknown[] } };
    expect(faults.data.faults).toMatchObject([
      { status: "final", outcome: "waived_system", waiver: "special_mode" },
    ]);
  });
});
