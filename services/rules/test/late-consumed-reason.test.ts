import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import {
  createFaultService,
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  REASON_ARRIVAL_GRACE_MS,
} from "../src/fault";
import {
  createWeeklyPenaltyService,
  InMemoryWeeklyPenaltyStore,
} from "../src/weekly-fault-penalty";
import { detected, given, HOUR, iso, MIN, T0, askAtOnce } from "./fault-fixtures";

const USER = "u-late";
const FULL = DEFAULT_FAULT_SETTINGS.weights.camera_off;
const HONEST = 2;

function setup(options: { quotaPerWeek?: number } = {}) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  const errors: unknown[] = [];
  const asked: Date[] = [];
  /** What the bus still holds: events published to `rules` and not yet consumed. */
  const bus = { queued: [] as EventEnvelope[], down: false };
  const svc = askAtOnce(
    createFaultService({
      store,
      publish: (e) => void events.push(e),
      readSettings: async () => ({
        ...DEFAULT_FAULT_SETTINGS,
        quotaPerWeek: options.quotaPerWeek ?? DEFAULT_FAULT_SETTINGS.quotaPerWeek,
      }),
      reasonsConsumedUpTo: async (upTo) => {
        asked.push(upTo);
        if (bus.down) throw new Error("bus down");
        return bus.queued.every((e) => Date.parse(e.occurredAt) > upTo.getTime());
      },
      onConsumptionCheckError: (err) => void errors.push(err),
    }),
  );
  const fault = () => store.list(USER)[0]!;
  const deadline = () => Date.parse(fault().faultDeadline) - T0.getTime();
  const at = (ms: number) => new Date(T0.getTime() + ms);
  /** A time well after the deadline and its arrival grace. */
  const late = () => at(deadline() + HOUR);
  const consume = async (now: Date) => {
    for (const e of bus.queued.splice(0)) await svc.onReasonGiven(e, now);
  };
  return { svc, store, events, errors, asked, bus, fault, deadline, at, late, consume };
}

/** A fault already detected, with a `reason.given` still queued on the bus. */
async function withQueuedReason(givenAt: number | "deadline-1min", quotaPerWeek?: number) {
  const ctx = setup({ quotaPerWeek });
  await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
  const sent = givenAt === "deadline-1min" ? ctx.deadline() - MIN : givenAt;
  ctx.bus.queued.push(given(USER, "s1", sent));
  return ctx;
}

describe("a reason given in time but not yet consumed", () => {
  const cases = [
    { name: "within the quota", sent: MIN, quota: 3, points: HONEST, honest: true },
    { name: "just before the deadline", sent: "deadline-1min", quota: 3, points: HONEST },
    { name: "beyond the quota", sent: MIN, quota: 0, points: FULL },
  ] as const;

  it.each(cases)("holds the fault open and then counts: $name", async (c) => {
    const ctx = await withQueuedReason(c.sent, c.quota);

    expect((await ctx.svc.runJob(ctx.late())).settled).toBe(0);
    expect(ctx.fault()).toMatchObject({ status: "recorded", points: FULL, reasonRef: null });
    expect(ctx.events.map((e) => e.type)).not.toContain("fault.final");

    await ctx.consume(ctx.late());
    await ctx.svc.runJob(ctx.late());

    expect(ctx.fault()).toMatchObject({
      status: "final",
      points: c.points,
      reasonRef: "ticket-s1",
    });
    expect(ctx.events.filter((e) => e.type === "fault.final")).toHaveLength(1);
    expect(ctx.events.at(-1)!.payload).toMatchObject({ points: c.points });
    expect(ctx.store.audit(USER).at(-1)!.detail).toMatchObject({ points: c.points });
  });

  it("counts when the fault itself was still queued with it", async () => {
    const ctx = setup();
    ctx.bus.queued.push(given(USER, "s1", MIN));
    const now = ctx.at(30 * 24 * HOUR);
    await ctx.svc.onFaultDetected(detected(USER, "s1"), now);
    await ctx.svc.runJob(now);
    expect(ctx.fault().status).not.toBe("final");
    await ctx.consume(now);
    await ctx.svc.runJob(now);
    expect(ctx.fault()).toMatchObject({ status: "final", points: HONEST });
  });

  it("does not let a late card answer finalise the fault or add a reason", async () => {
    const ctx = await withQueuedReason(MIN);
    const res = await ctx.svc.answer(
      USER,
      ctx.fault().id,
      { reasonRef: "card", evidenceCount: 0 },
      ctx.late(),
    );
    expect(res).toEqual({ ok: false, error: "rules.fault_final" });
    expect(ctx.fault()).toMatchObject({ status: "pending_reason", reasonRef: null });
    await ctx.consume(ctx.late());
    await ctx.svc.runJob(ctx.late());
    expect(ctx.fault()).toMatchObject({ status: "final", points: HONEST, reasonRef: "ticket-s1" });
  });

  it("keeps the week's penalty waiting until the reason has been counted", async () => {
    const ctx = await withQueuedReason(MIN);
    const issued: number[] = [];
    const weekly = createWeeklyPenaltyService({
      faultStore: ctx.store,
      weeklyStore: new InMemoryWeeklyPenaltyStore(),
      penalties: {
        issueMonitoring: async (_userId, input) => {
          issued.push(input.amountVnd);
          return { penaltyId: "p1" } as never;
        },
      },
      readSettings: async () => ({
        thresholds: [
          { points: HONEST, amountVnd: 10_000 },
          { points: FULL, amountVnd: 20_000 },
        ],
        weeklyCapVnd: 100_000,
      }),
    });
    const closed = {
      id: "week-closed-w1",
      type: "week.closed",
      userId: USER,
      occurredAt: iso(0),
      schemaVersion: 1,
      payload: { weekId: "w1", firstDay: "2026-11-23", weekIndexInCycle: 1 },
    } as EventEnvelope;

    await ctx.svc.runJob(ctx.late());
    expect(await weekly.onWeekClosed(closed, ctx.late())).toMatchObject({ waiting: true });
    await ctx.consume(ctx.late());
    await ctx.svc.runJob(ctx.late());
    expect(await weekly.runDeferred(ctx.late())).toMatchObject([{ points: HONEST }]);
    expect(issued).toEqual([10_000]);
  });
});

describe("when a fault may be settled", () => {
  const cases = [
    { name: "before the deadline", offset: -1, status: "recorded", asks: false },
    { name: "at the deadline", offset: 0, status: "recorded", asks: false },
    {
      name: "just before the arrival grace ends",
      offset: REASON_ARRIVAL_GRACE_MS - 1,
      status: "recorded",
      asks: false,
    },
    { name: "when the grace ends", offset: REASON_ARRIVAL_GRACE_MS, status: "final", asks: true },
  ] as const;

  it.each(cases)("$name", async (c) => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    await ctx.svc.runJob(ctx.at(ctx.deadline() + c.offset));
    expect(ctx.fault()).toMatchObject({ status: c.status, points: FULL });
    expect(ctx.asked).toEqual(c.asks ? [ctx.at(ctx.deadline() + REASON_ARRIVAL_GRACE_MS)] : []);
  });

  it("is not held by events published after the deadline and its grace", async () => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    ctx.bus.queued.push(given(USER, "other", ctx.deadline() + REASON_ARRIVAL_GRACE_MS + 1));
    await ctx.svc.runJob(ctx.late());
    expect(ctx.fault()).toMatchObject({ status: "final", points: FULL });
  });

  it("does not wait for the bus when the fault already has its reason", async () => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    await ctx.svc.onReasonGiven(given(USER, "s1"), ctx.at(MIN));
    ctx.bus.down = true;
    await ctx.svc.runJob(ctx.late());
    expect(ctx.fault()).toMatchObject({ status: "final", points: HONEST });
    expect(ctx.asked).toEqual([]);
  });

  it("stays open while the bus cannot be asked, and is settled afterwards", async () => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    ctx.bus.down = true;
    await ctx.svc.runJob(ctx.late());
    expect(ctx.fault().status).toBe("recorded");
    expect(ctx.errors).toHaveLength(1);
    ctx.bus.down = false;
    await ctx.svc.runJob(ctx.late());
    expect(ctx.fault()).toMatchObject({ status: "final", points: FULL });
  });

  it("never changes a final fault when a reason is consumed after it", async () => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    await ctx.svc.runJob(ctx.late());
    const before = { fault: ctx.fault(), audit: ctx.store.audit(USER).length };
    await ctx.svc.onReasonGiven(given(USER, "s1"), ctx.late());
    await ctx.svc.runJob(ctx.late());
    expect(ctx.fault()).toEqual(before.fault);
    expect(ctx.store.audit(USER)).toHaveLength(before.audit);
  });
});
