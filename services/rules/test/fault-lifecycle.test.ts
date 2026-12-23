import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload } from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  createFaultService,
  type FaultSettings,
} from "../src/fault";
import { computeFaultDeadline, defaultWeekClose } from "../src/fault-lifecycle";
import { askAtOnce, sentFor } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const REASON = "55555555-5555-4555-8555-555555555555";
const H = 3_600_000;
// Thursday 2026-11-26 03:00 UTC; the UTC week (Monday start) closes on 2026-11-30 00:00 UTC.
const T0 = new Date("2026-11-26T03:00:00.000Z");
const WEEK_CLOSE = new Date("2026-11-30T00:00:00.000Z");
const at = (base: Date, ms: number) => new Date(base.getTime() + ms);

describe("computeFaultDeadline (table)", () => {
  const cases = [
    { name: "early in the week: the week close", hoursBefore: 80, min: 12, deadlineHours: 0 },
    {
      name: "exactly min hours before: the week close",
      hoursBefore: 12,
      min: 12,
      deadlineHours: 0,
    },
    {
      name: "2 hours before with min 12: 12 hours after the fault",
      hoursBefore: 2,
      min: 12,
      deadlineHours: 10,
    },
    { name: "at the close itself: min hours after", hoursBefore: 0, min: 12, deadlineHours: 12 },
    { name: "follows a user setting of 24", hoursBefore: 2, min: 24, deadlineHours: 22 },
    { name: "min 1 near the close", hoursBefore: 0.5, min: 1, deadlineHours: 0.5 },
  ] as const;
  it.each(cases)("$name", ({ hoursBefore, min, deadlineHours }) => {
    const occurredAt = at(WEEK_CLOSE, -hoursBefore * H);
    const d = computeFaultDeadline({ occurredAt, weekCloseAt: WEEK_CLOSE, minAnswerHours: min });
    expect(d.getTime()).toBe(WEEK_CLOSE.getTime() + deadlineHours * H);
  });
});

describe("defaultWeekClose", () => {
  it.each([
    ["2026-11-26T03:00:00.000Z", "2026-11-30T00:00:00.000Z"],
    ["2026-11-30T00:00:00.000Z", "2026-12-07T00:00:00.000Z"],
    ["2026-11-29T23:59:59.000Z", "2026-11-30T00:00:00.000Z"],
  ])("%s closes %s", (t, close) => {
    expect(defaultWeekClose(new Date(t)).toISOString()).toBe(close);
  });
});

type Detected = EventPayload<"fault.detected">;
const detected = (over: Partial<Detected> = {}): Detected => ({
  signalRef: "sig-1",
  type: "no_face",
  occurredAt: T0.toISOString(),
  reason: "none",
  reasonRef: null,
  reasonKind: null,
  overlapsOutage: false,
  ...over,
});
const env = (p: Detected, id = "44444444-4444-4444-8444-444444444444"): EventEnvelope =>
  ({
    id,
    type: "fault.detected",
    userId: USER,
    occurredAt: p.occurredAt,
    schemaVersion: 1,
    payload: p,
  }) as EventEnvelope;

function setup(settings: FaultSettings = DEFAULT_FAULT_SETTINGS) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  let n = 0;
  const svc = askAtOnce(
    createFaultService({
      store,
      publish: (e) => void events.push(e),
      readSettings: async () => settings,
      newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    }),
  );
  const only = () => store.list(USER)[0]!;
  return { svc, store, events, only };
}

describe("a new fault", () => {
  it("opens as pending_reason with no points and a fault deadline", async () => {
    const { svc, only, events, store } = setup();
    const r = await svc.onFaultDetected(env(detected()), T0);
    expect(r.status).toBe("pending_reason");
    expect(only()).toMatchObject({
      status: "pending_reason",
      points: 0,
      outcome: null,
      faultDeadline: WEEK_CLOSE.toISOString(),
    });
    expect(events.map((e) => e.type)).toEqual(["fault.opened"]);
    expect(events[0]!.payload).toMatchObject({
      faultId: only().id,
      faultDeadline: WEEK_CLOSE.toISOString(),
    });
    expect(store.audit(USER).map((a) => a.action)).toEqual([
      "fault.opened",
      "fault.question_delivered",
    ]);
  });

  it("with a reason already given is recorded with the honest multiplier", async () => {
    const { svc, only, events } = setup();
    await svc.onFaultDetected(
      env(detected({ reason: "given", reasonRef: REASON, reasonKind: "water" })),
      T0,
    );
    expect(only()).toMatchObject({ status: "recorded", points: 1, reasonRef: REASON });
    expect(events.map((e) => e.type)).toEqual(["fault.opened", "fault.recorded"]);
  });
});

describe("AC2: fault deadline near the week close", () => {
  it("a fault 2 hours before the close with min_answer_hours 12 is due 12 hours after it", async () => {
    const { svc, only } = setup({ ...DEFAULT_FAULT_SETTINGS, minAnswerHours: 12 });
    const occurredAt = at(WEEK_CLOSE, -2 * H);
    await svc.onFaultDetected(env(detected({ occurredAt: occurredAt.toISOString() })), occurredAt);
    expect(only().faultDeadline).toBe(at(occurredAt, 12 * H).toISOString());
  });

  it("the deadline is settable per user", async () => {
    const { svc, only } = setup({ ...DEFAULT_FAULT_SETTINGS, minAnswerHours: 30 });
    const occurredAt = at(WEEK_CLOSE, -2 * H);
    await svc.onFaultDetected(env(detected({ occurredAt: occurredAt.toISOString() })), occurredAt);
    expect(only().faultDeadline).toBe(at(occurredAt, 30 * H).toISOString());
  });
});

describe("answering a fault", () => {
  it("reason without evidence: recorded with the honest multiplier", async () => {
    const { svc, only, events } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    const r = await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 0 }, at(T0, H));
    expect(r).toMatchObject({ ok: true });
    expect(only()).toMatchObject({ status: "recorded", points: 1, reasonRef: REASON });
    expect(events.map((e) => e.type)).toEqual(["fault.opened", "fault.recorded"]);
  });

  it("reason with one valid evidence file: under_review, points not counted", async () => {
    const { svc, only, events, store } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 1 }, at(T0, H));
    expect(only()).toMatchObject({ status: "under_review", points: 0, outcome: null });
    expect(events.map((e) => e.type)).toEqual(["fault.opened", "fault.under_review"]);
    expect(store.audit(USER).map((a) => a.action)).toEqual([
      "fault.opened",
      "fault.question_delivered",
      "fault.under_review",
    ]);
  });

  it("a recorded fault can still move to under_review when evidence arrives", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 0 }, at(T0, H));
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 2 }, at(T0, 2 * H));
    expect(only().status).toBe("under_review");
  });

  it("evidence without any reason is refused", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    const r = await svc.answer(USER, only().id, { reasonRef: null, evidenceCount: 1 }, at(T0, H));
    expect(r).toEqual({ ok: false, error: "rules.reason_required" });
    expect(only().status).toBe("pending_reason");
  });

  it("an unknown fault is refused", async () => {
    const { svc } = setup();
    const r = await svc.answer(USER, "nope", { reasonRef: REASON, evidenceCount: 0 }, T0);
    expect(r).toEqual({ ok: false, error: "rules.fault_not_found" });
  });

  it("a reason beyond the weekly quota scores as silent", async () => {
    const { svc, store } = setup({ ...DEFAULT_FAULT_SETTINGS, quotaPerWeek: 0 });
    await svc.onFaultDetected(env(detected()), T0);
    const id = store.list(USER)[0]!.id;
    await svc.answer(USER, id, { reasonRef: REASON, evidenceCount: 0 }, at(T0, H));
    expect(store.list(USER)[0]).toMatchObject({ status: "recorded", points: 2 });
  });
});

describe("silent timeout (monitor.urgent_silent_fault_after_seconds)", () => {
  const settings = { ...DEFAULT_FAULT_SETTINGS, urgentSilentAfterSeconds: 300 };
  it.each([
    { name: "one second before", ms: 299_000, status: "pending_reason", points: 0 },
    { name: "exactly at the limit", ms: 300_000, status: "recorded", points: 2 },
    { name: "after the limit", ms: 301_000, status: "recorded", points: 2 },
  ])("$name", async ({ ms, status, points }) => {
    const { svc, only } = setup(settings);
    await svc.onFaultDetected(env(detected()), T0);
    await svc.runJob(at(T0, ms));
    expect(only()).toMatchObject({ status, points });
  });

  it("the user may still add a reason or evidence after the timeout", async () => {
    const { svc, only } = setup(settings);
    await svc.onFaultDetected(env(detected()), T0);
    await svc.runJob(at(T0, 301_000));
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 1 }, at(T0, H));
    expect(only().status).toBe("under_review");
  });

  it("follows the setting", async () => {
    const { svc, only } = setup({ ...settings, urgentSilentAfterSeconds: 60 });
    await svc.onFaultDetected(env(detected()), T0);
    await svc.runJob(at(T0, 60_000));
    expect(only().status).toBe("recorded");
  });
});

describe("AC1: the deadline passes", () => {
  it("pending_reason with no answer at the week close is final with full points", async () => {
    const { svc, only, events } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.runJob(WEEK_CLOSE);
    expect(only()).toMatchObject({ status: "final", outcome: "kept", points: 2 });
    expect(events.at(-1)).toMatchObject({
      type: "fault.final",
      payload: { faultId: only().id, outcome: "kept", points: 2 },
    });
  });

  it("is not final one millisecond before the deadline", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.runJob(at(WEEK_CLOSE, -1));
    // Past the silent timeout it is recorded with full points, but not final yet.
    expect(only()).toMatchObject({ status: "recorded", points: 2 });
  });

  it("a recorded fault becomes final with the points it has", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 0 }, at(T0, H));
    await svc.runJob(WEEK_CLOSE);
    expect(only()).toMatchObject({ status: "final", outcome: "kept", points: 1 });
  });

  it("a fault under review is not finalised by the deadline", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 1 }, at(T0, H));
    await svc.runJob(at(WEEK_CLOSE, 100 * H));
    expect(only().status).toBe("under_review");
  });

  it("a fault near the close is not final at the week close but at its own deadline", async () => {
    const { svc, only } = setup();
    const occurredAt = at(WEEK_CLOSE, -2 * H);
    await svc.onFaultDetected(env(detected({ occurredAt: occurredAt.toISOString() })), occurredAt);
    await svc.runJob(WEEK_CLOSE);
    expect(only().status).not.toBe("final");
    await svc.runJob(at(occurredAt, 12 * H));
    expect(only()).toMatchObject({ status: "final", outcome: "kept" });
  });

  it("running the job twice settles once", async () => {
    const { svc, events, store } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.runJob(WEEK_CLOSE);
    await svc.runJob(WEEK_CLOSE);
    expect(events.filter((e) => e.type === "fault.final")).toHaveLength(1);
    expect(store.audit(USER).filter((a) => a.action === "fault.final")).toHaveLength(1);
  });
});

describe("review outcomes (reviewEvidence result applied)", () => {
  const table = [
    { outcome: "accepted", points: 0 },
    { outcome: "partly_accepted", points: 1 },
    { outcome: "kept", points: 2 },
  ] as const;
  it.each(table)("$outcome leaves $points points", async ({ outcome, points }) => {
    const { svc, only, events } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 1 }, at(T0, H));
    const r = await svc.finishReview(USER, only().id, outcome, at(T0, 2 * H));
    expect(r).toMatchObject({ ok: true });
    expect(only()).toMatchObject({ status: "final", outcome, points });
    expect(events.at(-1)).toMatchObject({ type: "fault.final", payload: { outcome, points } });
  });

  it("is refused for a fault that is not under review", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    expect(await svc.finishReview(USER, only().id, "accepted", T0)).toEqual({
      ok: false,
      error: "rules.fault_not_under_review",
    });
  });

  it("a review that returns after the deadline still finishes first", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 1 }, at(WEEK_CLOSE, -H));
    await svc.runJob(at(WEEK_CLOSE, 5 * H));
    await svc.finishReview(USER, only().id, "accepted", at(WEEK_CLOSE, 6 * H));
    expect(only()).toMatchObject({ status: "final", outcome: "accepted", points: 0 });
  });
});

describe("AC3: nothing changes after final", () => {
  async function finalFault() {
    const ctx = setup();
    await ctx.svc.onFaultDetected(env(detected()), T0);
    await ctx.svc.runJob(WEEK_CLOSE);
    return ctx;
  }
  it("a reason cannot be added", async () => {
    const { svc, only } = await finalFault();
    const before = only();
    const r = await svc.answer(
      USER,
      before.id,
      { reasonRef: REASON, evidenceCount: 0 },
      WEEK_CLOSE,
    );
    expect(r).toEqual({ ok: false, error: "rules.fault_final" });
    expect(only()).toEqual(before);
  });
  it("evidence cannot be added", async () => {
    const { svc, only } = await finalFault();
    const before = only();
    const r = await svc.answer(
      USER,
      before.id,
      { reasonRef: REASON, evidenceCount: 3 },
      WEEK_CLOSE,
    );
    expect(r).toEqual({ ok: false, error: "rules.fault_final" });
    expect(only()).toEqual(before);
  });
  it("an answer sent after the deadline but before the job ran is refused and settles the fault", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected()), T0);
    const r = await svc.answer(
      USER,
      only().id,
      { reasonRef: REASON, evidenceCount: 0 },
      at(WEEK_CLOSE, H),
    );
    expect(r).toEqual({ ok: false, error: "rules.fault_final" });
    expect(only()).toMatchObject({ status: "final", outcome: "kept", points: 2 });
  });
  it("a review result cannot change a final fault", async () => {
    const { svc, only } = await finalFault();
    expect(await svc.finishReview(USER, only().id, "accepted", WEEK_CLOSE)).toEqual({
      ok: false,
      error: "rules.fault_not_under_review",
    });
    expect(only().outcome).toBe("kept");
  });
});

describe("system waiver", () => {
  it.each(["pending_reason", "recorded", "under_review"] as const)(
    "an incident waives a %s fault to final waived_system",
    async (from) => {
      const { svc, only, events } = setup();
      await svc.onFaultDetected(env(detected()), T0);
      if (from !== "pending_reason") {
        await svc.answer(
          USER,
          only().id,
          { reasonRef: REASON, evidenceCount: from === "under_review" ? 1 : 0 },
          at(T0, H),
        );
      }
      await svc.onIncidentEvent(
        {
          id: "55555555-5555-4555-8555-000000000001",
          type: "incident.declared",
          userId: "00000000-0000-4000-8000-000000000000",
          occurredAt: T0.toISOString(),
          schemaVersion: 1,
          payload: {
            incidentId: "77777777-7777-4777-8777-777777777777",
            startsAt: at(T0, -H).toISOString(),
            endsAt: at(T0, H).toISOString(),
            scope: "all",
          },
        } as EventEnvelope,
        at(T0, 3 * H),
      );
      expect(only()).toMatchObject({
        status: "final",
        outcome: "waived_system",
        waiver: "admin_incident",
      });
      expect(events.at(-1)).toMatchObject({
        type: "fault.final",
        payload: { outcome: "waived_system", cause: "admin_incident" },
      });
    },
  );

  it("an outage-overlapping fault is final waived_system at detection", async () => {
    const { svc, only, events } = setup();
    await svc.onFaultDetected(env(detected({ overlapsOutage: true })), T0);
    expect(only()).toMatchObject({
      status: "final",
      outcome: "waived_system",
      waiver: "heartbeat_gap_outage",
      // Kept for the weekly report; the week's total excludes waived_system.
      points: 2,
    });
    expect(events.map((e) => e.type)).toEqual(["fault.final"]);
  });

  it("cannot answer a waived fault", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(env(detected({ overlapsOutage: true })), T0);
    expect(await svc.answer(USER, only().id, { reasonRef: REASON, evidenceCount: 0 }, T0)).toEqual({
      ok: false,
      error: "rules.fault_final",
    });
  });
});

describe("runFaultJob in the app", () => {
  it("finalises a fault, then issues the week's penalty that was waiting for it", async () => {
    const { createApp } = await import("../src/app");
    const { loadConfig } = await import("@my-wife/config");
    const events: EventEnvelope[] = [];
    const store = new InMemoryFaultStore();
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      faultStore: store,
      publish: (e) => void events.push(e),
      readWeeklyPenaltySettings: async () => ({
        thresholds: [{ points: 2, amountVnd: 20_000 }],
        weeklyCapVnd: 60_000,
      }),
    });
    const post = (url: string, body: object) => app.inject({ method: "POST", url, payload: body });
    await post("/events/fault-detected", env(detected()));
    await post("/events/urgent-sent", sentFor(env(detected())));
    const weekClosed = {
      id: "66666666-6666-4666-8666-666666666666",
      type: "week.closed",
      userId: USER,
      occurredAt: WEEK_CLOSE.toISOString(),
      schemaVersion: 1,
      payload: {
        weekId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        firstDay: "2026-11-23",
        weekIndexInCycle: 1,
      },
    };
    await post("/events/week-closed", weekClosed);
    expect(events.map((e) => e.type)).toEqual(["fault.opened"]);
    await app.runFaultJob!(WEEK_CLOSE);
    expect(events.map((e) => e.type)).toEqual([
      "fault.opened",
      "fault.recorded",
      "fault.final",
      "penalty.issued",
    ]);
    await app.close();
  });
});
