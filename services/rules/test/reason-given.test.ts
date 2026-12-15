import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  createFaultService,
  type FaultSettings,
} from "../src/fault";
import { createApp } from "../src/app";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";
const TICKET = "66666666-6666-4666-8666-666666666666";
const T0 = new Date("2026-11-26T03:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();

const detected = (signalRef: string, at = 0, id = "1"): EventEnvelope =>
  ({
    id: `44444444-4444-4444-8444-${id.padStart(12, "0")}`,
    type: "fault.detected",
    userId: USER,
    occurredAt: iso(at),
    schemaVersion: 1,
    payload: {
      signalRef,
      type: "camera_off",
      occurredAt: iso(at),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
    },
  }) as EventEnvelope;

const given = (signalRef: string, ticketId = TICKET, userId = USER): EventEnvelope =>
  ({
    id: "77777777-7777-4777-8777-777777777777",
    type: "reason.given",
    userId,
    occurredAt: iso(MIN),
    schemaVersion: 1,
    payload: { ticketId, signalRef, kind: "restroom", givenAt: iso(MIN) },
  }) as EventEnvelope;

function setup(settings: FaultSettings = DEFAULT_FAULT_SETTINGS) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  let n = 0;
  const svc = createFaultService({
    store,
    publish: (e) => void events.push(e),
    readSettings: async () => settings,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  });
  return { svc, store, events };
}

describe("onReasonGiven scores the fault opened at ticket open", () => {
  const cases = [
    { name: "an honest reason records the fault at the honest multiplier", quota: 3, honest: true },
    { name: "a reason beyond the weekly quota keeps full points", quota: 0, honest: false },
  ];
  it.each(cases)("$name", async ({ quota, honest }) => {
    const { svc, store, events } = setup({ ...DEFAULT_FAULT_SETTINGS, quotaPerWeek: quota });
    await svc.onFaultDetected(detected("s1"), T0);
    expect(store.list(USER)[0]).toMatchObject({ status: "pending_reason", points: 0 });
    const res = await svc.onReasonGiven(given("s1"), new Date(T0.getTime() + MIN));
    expect(res).toEqual({ applied: true });
    const fault = store.list(USER)[0]!;
    expect(fault).toMatchObject({ status: "recorded", reasonRef: TICKET, honestReason: honest });
    const full = DEFAULT_FAULT_SETTINGS.weights.camera_off;
    if (honest) expect(fault.points).toBeLessThan(full);
    else expect(fault.points).toBe(full);
    expect(events.filter((e) => e.type === "fault.recorded")).toHaveLength(1);
  });

  it("counts honest reasons per type and week against the quota", async () => {
    const { svc, store } = setup({ ...DEFAULT_FAULT_SETTINGS, quotaPerWeek: 1 });
    for (const [i, ref] of ["a", "b"].entries()) {
      await svc.onFaultDetected(detected(ref, i * 10 * MIN, String(i + 1)), T0);
      await svc.onReasonGiven(given(ref, `66666666-6666-4666-8666-66666666666${i}`), T0);
    }
    expect(store.list(USER).map((f) => f.honestReason)).toEqual([true, false]);
  });

  it("is a no-op on a duplicate delivery", async () => {
    const { svc, store, events } = setup();
    await svc.onFaultDetected(detected("s1"), T0);
    await svc.onReasonGiven(given("s1"), T0);
    const before = JSON.stringify(store.list(USER));
    const recorded = events.length;
    expect(await svc.onReasonGiven(given("s1"), T0)).toEqual({ applied: false });
    expect(JSON.stringify(store.list(USER))).toBe(before);
    expect(events).toHaveLength(recorded);
  });

  it("is a no-op for an unknown fault or another user's fault", async () => {
    const { svc, store } = setup();
    await svc.onFaultDetected(detected("s1"), T0);
    expect(await svc.onReasonGiven(given("nope"), T0)).toEqual({ applied: false });
    const other = "22222222-2222-4222-8222-222222222222";
    expect(await svc.onReasonGiven(given("s1", TICKET, other), T0)).toEqual({ applied: false });
    expect(store.list(USER)[0]?.status).toBe("pending_reason");
  });

  it("is a no-op on a final fault", async () => {
    const { svc, store } = setup();
    await svc.onFaultDetected(detected("s1"), T0);
    const far = new Date(T0.getTime() + 400 * 24 * 3_600_000);
    await svc.runJob(far);
    expect(store.list(USER)[0]?.status).toBe("final");
    expect(await svc.onReasonGiven(given("s1"), far)).toEqual({ applied: false });
  });
});

describe("bus bridge: ticket -> reason.given -> scored", () => {
  it("POST /events/reason-given scores the pending fault, and rejects other events", async () => {
    const app = createApp(config, { now: () => new Date(T0.getTime() + MIN) });
    const post = (url: string, payload: EventEnvelope) =>
      app.inject({ method: "POST", url, payload: payload as unknown as object });
    expect((await post("/events/fault-detected", detected("s1"))).statusCode).toBe(200);
    expect((await post("/events/reason-given", detected("s1"))).statusCode).toBe(400);
    const res = await post("/events/reason-given", given("s1"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, data: { applied: true } });
    const list = await app.inject({
      method: "GET",
      url: "/faults",
      headers: { "x-user-id": USER },
    });
    expect(list.json().data.faults[0]).toMatchObject({
      signalRef: "s1",
      status: "recorded",
      reasonRef: TICKET,
    });
    expect((await post("/events/reason-given", given("s1"))).json().data.applied).toBe(false);
  });
});
