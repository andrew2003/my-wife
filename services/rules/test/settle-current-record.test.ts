import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createFaultService, DEFAULT_FAULT_SETTINGS, InMemoryFaultStore } from "../src/fault";
import { detected, given, HOUR, iso, MIN, T0, askAtOnce } from "./fault-fixtures";

const USER = "u-settle";
const DAY = 24 * HOUR;
const FULL = DEFAULT_FAULT_SETTINGS.weights.camera_off;
const HONEST = 2;
const at = (ms: number) => new Date(T0.getTime() + ms);
const SILENT = at(DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds * 1000 + MIN);
const LATE = at(30 * DAY);

function setup(quotaPerWeek = DEFAULT_FAULT_SETTINGS.quotaPerWeek) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  const svc = askAtOnce(
    createFaultService({
      store,
      publish: (e) => void events.push(e),
      readSettings: async () => ({ ...DEFAULT_FAULT_SETTINGS, quotaPerWeek }),
    }),
  );
  const fault = () => store.list(USER)[0]!;
  /** A reason that is stored but never reached its fault (the process stopped in between). */
  const hold = (givenAt = MIN) =>
    store.holdReason(USER, {
      signalRef: "s1",
      ticketId: "ticket-s1",
      givenAt: iso(givenAt),
      sourceEventId: "given-s1",
    });
  /** Runs `work` once, right after the next read of the user's list and before it is used. */
  const afterNextRead = (work: () => Promise<unknown>) => {
    const list = store.list.bind(store);
    let armed = true;
    store.list = ((userId: string) => {
      const snapshot = [...list(userId)];
      if (!armed) return snapshot;
      armed = false;
      return work().then(() => snapshot);
    }) as typeof store.list;
  };
  return { svc, store, events, fault, hold, afterNextRead };
}

describe("a held reason that never reached its fault", () => {
  const cases = [
    { name: "within the quota", quota: 3, givenAt: MIN, points: HONEST, reasonRef: "ticket-s1" },
    { name: "beyond the quota", quota: 0, givenAt: MIN, points: FULL, reasonRef: "ticket-s1" },
    {
      name: "given after the deadline",
      quota: 3,
      givenAt: 29 * DAY,
      points: FULL,
      reasonRef: null,
    },
  ];

  it.each(cases)("is applied before the fault is final: $name", async (c) => {
    const { svc, store, fault, hold } = setup(c.quota);
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    hold(c.givenAt);
    await svc.runJob(LATE);
    expect(fault()).toMatchObject({ status: "final", points: c.points, reasonRef: c.reasonRef });
    const actions = store.audit(USER).map((a) => a.action);
    expect(actions.at(-1)).toBe("fault.final");
    expect(store.audit(USER).at(-1)!.detail).toMatchObject({ points: c.points });
  });

  it("is applied instead of the silent timeout", async () => {
    const { svc, events, fault, hold } = setup();
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    hold();
    expect(await svc.runJob(SILENT)).toEqual({ timedOut: 0, settled: 0 });
    expect(fault()).toMatchObject({ status: "recorded", points: HONEST, reasonRef: "ticket-s1" });
    expect(events.map((e) => e.type)).toEqual(["fault.opened", "fault.recorded"]);
  });

  it("is applied before a late card answer finalises the fault", async () => {
    const { svc, fault, hold } = setup();
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    hold();
    const res = await svc.answer(USER, fault().id, { reasonRef: "card", evidenceCount: 0 }, LATE);
    expect(res).toEqual({ ok: false, error: "rules.fault_final" });
    expect(fault()).toMatchObject({ status: "final", points: HONEST, reasonRef: "ticket-s1" });
  });
});

describe("a reason recorded after the job read its list", () => {
  type Ctx = ReturnType<typeof setup>;
  const viaTicket = ({ svc }: Ctx) => svc.onReasonGiven(given(USER, "s1"), at(MIN));
  const viaCard = ({ svc, store }: Ctx) =>
    svc.answer(
      USER,
      (store.audit(USER)[0] as { faultId: string }).faultId,
      { reasonRef: "card", evidenceCount: 0 },
      at(MIN),
    );
  const cases = [
    { name: "ticket reason, fault read as pending", timedOut: false, answer: viaTicket, now: LATE },
    { name: "card reason, fault read as pending", timedOut: false, answer: viaCard, now: LATE },
    { name: "ticket reason, fault read as recorded", timedOut: true, answer: viaTicket, now: LATE },
    { name: "card reason, fault read as recorded", timedOut: true, answer: viaCard, now: LATE },
    { name: "at the silent timeout", timedOut: false, answer: viaTicket, now: SILENT },
  ];

  it.each(cases)("keeps the honest points: $name", async (c) => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    if (c.timedOut) await ctx.svc.runJob(SILENT);
    ctx.afterNextRead(() => c.answer(ctx));
    await ctx.svc.runJob(c.now);
    expect(ctx.fault()).toMatchObject({
      status: c.now === LATE ? "final" : "recorded",
      points: HONEST,
    });
    expect(ctx.events.at(-1)!.payload).toMatchObject({ points: HONEST });
  });

  it("keeps the honest points on a fault waived by an incident", async () => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    await ctx.svc.runJob(SILENT);
    ctx.afterNextRead(() => viaTicket(ctx));
    await ctx.svc.onIncidentEvent(
      {
        id: "inc-1",
        type: "incident.declared",
        userId: USER,
        occurredAt: iso(HOUR),
        schemaVersion: 1,
        payload: { incidentId: "i1", startsAt: iso(-HOUR), endsAt: iso(HOUR), scope: [USER] },
      } as EventEnvelope,
      at(HOUR),
    );
    expect(ctx.fault()).toMatchObject({ outcome: "waived_system", points: HONEST });
  });
});

describe("two concurrent answers at the quota limit", () => {
  const cases = [
    { name: "two reasons", evidence: [0, 0], status: "recorded", points: HONEST },
    { name: "two evidence uploads", evidence: [1, 1], status: "under_review", points: 0 },
    {
      name: "a reason and an evidence upload",
      evidence: [0, 1],
      status: "under_review",
      points: 0,
    },
  ] as const;

  it.each(cases)("neither counts against itself: $name", async ({ evidence, status, points }) => {
    const { svc, store, fault } = setup(1);
    await svc.onFaultDetected(detected(USER, "s1"), T0);
    const id = fault().id;
    const results = await Promise.all(
      evidence.map((evidenceCount) =>
        svc.answer(USER, id, { reasonRef: "card", evidenceCount }, at(MIN)),
      ),
    );
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(fault()).toMatchObject({ status, points, honestReason: true });
    // After the opening and the delivery of the question.
    for (const a of store.audit(USER).slice(2)) expect(a.detail).toMatchObject({ honest: true });
  });
});
