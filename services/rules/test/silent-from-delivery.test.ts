import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  createFaultService,
  type FaultSettings,
} from "../src/fault";
import { createApp } from "../src/app";

// Issue 1610: the question can be held back or never sent, so the silence limit counts from the
// delivery of the urgent message, and a question that never arrived is never recorded as silent.

const USER = "11111111-1111-4111-8111-111111111111";
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const T0 = new Date("2026-11-26T03:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const SILENT = DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds * S;
const WEIGHT = DEFAULT_FAULT_SETTINGS.weights.no_face;

const envelope = (type: string, ms: number, payload: unknown): EventEnvelope =>
  ({
    id: `${type}-${ms}`,
    type,
    userId: USER,
    occurredAt: at(ms).toISOString(),
    schemaVersion: 1,
    payload,
  }) as EventEnvelope;

const detected = (openedMs = 0, over: Partial<EventPayload<"fault.detected">> = {}) =>
  envelope("fault.detected", openedMs, {
    signalRef: "sig-1",
    type: "no_face",
    occurredAt: T0.toISOString(),
    reason: "none",
    reasonRef: null,
    reasonKind: null,
    overlapsOutage: false,
    ...over,
  });

const sent = (ms: number, channel: "web" | "chat" = "web", signalRef?: string) =>
  envelope("urgent.sent", ms, { ticketId: "t1", channel, signalRef: signalRef ?? "sig-1" });

function setup(settings: Partial<FaultSettings> = {}) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  const svc = createFaultService({
    store,
    publish: (e) => void events.push(e),
    readSettings: async () => ({ ...DEFAULT_FAULT_SETTINGS, ...settings }),
  });
  return { svc, store, events, only: () => store.list(USER)[0]! };
}

describe("the silence limit starts at delivery", () => {
  const cases = [
    { name: "delivered at once", delivered: 0, silent: 300 },
    { name: "held by the minimum gap", delivered: 4 * MIN, silent: 300 },
    { name: "held past the silence limit of the opening", delivered: 20 * MIN, silent: 300 },
    { name: "a shorter silence set by the user", delivered: 5 * MIN, silent: 60 },
    { name: "a longer silence set by the user", delivered: 5 * MIN, silent: 900 },
  ];

  it.each(cases)("$name", async (c) => {
    const { svc, only, store } = setup({ urgentSilentAfterSeconds: c.silent });
    await svc.onFaultDetected(detected(), T0);
    await svc.onUrgentSent(sent(c.delivered), at(c.delivered));

    expect(await svc.runJob(at(c.delivered + c.silent * S - 1))).toEqual({
      timedOut: 0,
      settled: 0,
    });
    expect(only()).toMatchObject({ status: "pending_reason", points: 0 });
    expect(await svc.runJob(at(c.delivered + c.silent * S))).toEqual({ timedOut: 1, settled: 0 });
    expect(only()).toMatchObject({ status: "recorded", points: WEIGHT });
    expect(store.audit(USER).map((a) => a.action)).toEqual([
      "fault.opened",
      "fault.question_delivered",
      "fault.recorded",
    ]);
  });

  const repeats = [
    { name: "a later chat message", second: sent(4 * MIN, "chat") },
    { name: "a redelivered report", second: sent(MIN) },
  ];

  it.each(repeats)("keeps the first delivery through $name", async ({ second }) => {
    const { svc, only, store } = setup();
    await svc.onFaultDetected(detected(), T0);
    await svc.onUrgentSent(sent(MIN), at(MIN));
    expect(await svc.onUrgentSent(second, at(4 * MIN))).toEqual({ known: true, applied: false });
    await svc.runJob(at(MIN + SILENT));
    expect(only().status).toBe("recorded");
    expect(store.audit(USER).filter((a) => a.action === "fault.question_delivered")).toHaveLength(
      1,
    );
  });

  it("never counts from before the fact", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(detected(), T0);
    await svc.onUrgentSent(sent(-10 * MIN), T0);
    await svc.runJob(at(SILENT - 1));
    expect(only().status).toBe("pending_reason");
  });

  it("reports a fault it does not know, so that the report is tried again", async () => {
    const { svc } = setup();
    expect(await svc.onUrgentSent(sent(0), T0)).toEqual({ known: false, applied: false });
  });
});

describe("a question that was never delivered", () => {
  const moments = [
    { name: "long after the silence limit", ms: 2 * HOUR },
    { name: "a day later", ms: 24 * HOUR },
  ];

  it.each(moments)("is not recorded as silent $name", async ({ ms }) => {
    const { svc, only } = setup();
    await svc.onFaultDetected(detected(), T0);
    expect(await svc.runJob(at(ms))).toEqual({ timedOut: 0, settled: 0 });
    expect(only()).toMatchObject({ status: "pending_reason", points: 0 });
  });

  const DEFAULT = DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds;
  const HUGE = 1_000_000;
  // `left` is the time between the delivery and the deadline; undefined means never delivered.
  const atDeadline = [
    { name: "never delivered", silent: DEFAULT, left: undefined, points: 0 },
    { name: "never delivered, huge limit", silent: HUGE, left: undefined, points: 0 },
    { name: "less than the default limit left", silent: DEFAULT, left: SILENT - 1, points: 0 },
    { name: "exactly the default limit left", silent: DEFAULT, left: SILENT, points: WEIGHT },
    { name: "huge limit, delivered hours before", silent: HUGE, left: HOUR, points: WEIGHT },
    { name: "huge limit, default limit left", silent: HUGE, left: SILENT, points: WEIGHT },
    { name: "huge limit, less than the default left", silent: HUGE, left: SILENT - 1, points: 0 },
    { name: "short limit, exactly it left", silent: 60, left: MIN, points: WEIGHT },
    { name: "short limit, less than it left", silent: 60, left: MIN - 1, points: 0 },
    {
      name: "long limit, between default and it left",
      silent: 900,
      left: 2 * SILENT,
      points: WEIGHT,
    },
  ];

  it.each(atDeadline)("at the deadline: $name", async (c) => {
    const { svc, only, store } = setup({ urgentSilentAfterSeconds: c.silent });
    await svc.onFaultDetected(detected(), T0);
    const deadline = Date.parse(only().faultDeadline) - T0.getTime();
    if (c.left !== undefined) {
      const ms = deadline - c.left;
      await svc.onUrgentSent(sent(ms), at(ms));
    }
    await svc.runJob(at(deadline));
    expect(only()).toMatchObject({ status: "final", outcome: "kept", points: c.points });
    expect(store.audit(USER).at(-1)).toMatchObject({
      action: "fault.final",
      detail: { points: c.points },
    });
  });

  const lateReports = [
    { name: "answered", settle: false, status: "recorded" },
    { name: "final", settle: true, status: "final" },
  ];

  it.each(lateReports)("is not changed by a report after it is $name", async (c) => {
    const { svc, only, store } = setup();
    await svc.onFaultDetected(detected(), T0);
    if (c.settle) await svc.runJob(new Date(only().faultDeadline));
    else await svc.answer(USER, only().id, { reasonRef: "r1", evidenceCount: 0 }, at(MIN));
    const before = only();
    const audits = store.audit(USER).length;

    expect(await svc.onUrgentSent(sent(2 * MIN), at(2 * MIN))).toEqual({
      known: true,
      applied: false,
    });
    expect(only()).toEqual(before);
    expect(only().status).toBe(c.status);
    expect(store.audit(USER)).toHaveLength(audits);
  });

  it("can still be answered on its card", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(detected(), T0);
    await svc.answer(USER, only().id, { reasonRef: "r1", evidenceCount: 0 }, at(HOUR));
    expect(only()).toMatchObject({ status: "recorded", reasonRef: "r1" });
  });

  it("is delivered once the report arrives through the route", async () => {
    const store = new InMemoryFaultStore();
    let now = T0;
    const app = createApp({ logLevel: "silent" } as never, { faultStore: store, now: () => now });
    const post = (url: string, payload: EventEnvelope) =>
      app.inject({ method: "POST", url, payload: payload as never });
    const uuid = "22222222-2222-4222-8222-222222222222";
    const report = { ...sent(MIN), id: uuid };

    expect((await post("/events/urgent-sent", report)).statusCode).toBe(409);
    await post("/events/fault-detected", { ...detected(), id: uuid });
    now = at(MIN);
    expect((await post("/events/urgent-sent", report)).json()).toEqual({
      ok: true,
      data: { applied: true },
    });
    // A report without the signal, from a monitor before ADR 0147, is accepted and ignored.
    const old = { ...report, payload: { ticketId: "t1", channel: "web" } } as EventEnvelope;
    expect((await post("/events/urgent-sent", old)).json()).toEqual({
      ok: true,
      data: { applied: false },
    });
    await app.close();
  });
});
