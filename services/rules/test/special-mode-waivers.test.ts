import { describe, expect, it } from "vitest";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { CONSUMER_GROUPS, EVENT_ROUTES, specialModeDrainTarget } from "../src/event-streams";
import {
  countsTowardWeek,
  createFaultService,
  DEFAULT_FAULT_SETTINGS,
  findCoveringSpecialPeriod,
  InMemoryFaultStore,
  type FaultSettings,
} from "../src/fault";
import { config, detected, given, HOUR, iso, MIN, T0 } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** The envelope `schedule` publishes (its special-mode.ts `startedEvent`). */
function started(
  over: { userId?: string; periodId?: string; from?: number; to?: number; retro?: boolean } = {},
): EventEnvelope {
  const periodId = over.periodId ?? "p1";
  return {
    id: `special-mode-started-${periodId}`,
    type: "special_mode.started",
    userId: over.userId ?? USER,
    occurredAt: T0.toISOString(),
    schemaVersion: 1,
    payload: {
      periodId,
      kind: "sick",
      from: iso(over.from ?? -HOUR),
      to: iso(over.to ?? HOUR),
      retroactive: over.retro ?? false,
    },
  } as EventEnvelope;
}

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
  const only = (user = USER) => store.list(user)[0]!;
  return { svc, store, events, only };
}

describe("findCoveringSpecialPeriod: from is inclusive, to is exclusive", () => {
  const period = { id: "p1", from: iso(-HOUR), to: iso(HOUR) };
  const cases = [
    { name: "one ms before the start", at: -HOUR - 1, hit: false },
    { name: "at the start", at: -HOUR, hit: true },
    { name: "inside", at: 0, hit: true },
    { name: "one ms before the end", at: HOUR - 1, hit: true },
    { name: "at the end", at: HOUR, hit: false },
    { name: "after the end", at: 2 * HOUR, hit: false },
  ];
  it.each(cases)("$name", ({ at, hit }) => {
    expect(findCoveringSpecialPeriod(iso(at), [period]) !== undefined).toBe(hit);
  });
});

describe("special_mode.started waives the faults of its window", () => {
  const states = [
    { name: "pending_reason", prepare: async () => undefined },
    {
      name: "recorded",
      prepare: async (t: ReturnType<typeof setup>) => {
        await t.svc.onReasonGiven(given(USER, "1"), T0);
      },
    },
    {
      name: "under_review",
      prepare: async (t: ReturnType<typeof setup>) => {
        await t.svc.answer(USER, t.only().id, { reasonRef: "r", evidenceCount: 1 }, T0);
      },
    },
  ];
  it.each(states)(
    "a $name fault ends waived with cause special_mode",
    async ({ name, prepare }) => {
      const t = setup();
      await t.svc.onFaultDetected(detected(USER, "1"), T0);
      await prepare(t);
      expect(t.only().status).toBe(name);

      expect(await t.svc.onSpecialModeStarted(started(), T0)).toEqual({ waived: 1 });
      expect(t.only()).toMatchObject({
        status: "final",
        outcome: "waived_system",
        waiver: "special_mode",
        systemCause: "special_mode:p1",
      });
      expect(countsTowardWeek(t.only())).toBe(false);
      expect(t.store.audit(USER).at(-1)).toMatchObject({
        action: "fault.waived_system",
        detail: {
          sourceEventId: "special-mode-started-p1",
          periodId: "p1",
          cause: "special_mode",
          from: name,
        },
      });
      expect(t.events.filter((e) => e.type === "fault.final").map((e) => e.payload)).toEqual([
        expect.objectContaining({ outcome: "waived_system", cause: "special_mode" }),
      ]);
    },
  );

  it("waives the faults already recorded in a retroactive sick period", async () => {
    const t = setup();
    await t.svc.onFaultDetected(detected(USER, "1", -20 * HOUR), T0);
    await t.svc.onFaultDetected(detected(USER, "2", -10 * HOUR), T0);
    await t.svc.runJob(T0); // both silent: recorded with full points
    const res = await t.svc.onSpecialModeStarted(
      started({ from: -24 * HOUR, to: HOUR, retro: true }),
      T0,
    );
    expect(res).toEqual({ waived: 2 });
    expect(t.store.list(USER).map((f) => f.outcome)).toEqual(["waived_system", "waived_system"]);
  });

  const untouched = [
    { name: "a fault before the window", user: USER, at: -2 * HOUR },
    { name: "a fault at the exclusive end", user: USER, at: HOUR },
    { name: "another user's fault inside the window", user: OTHER, at: 0 },
  ];
  it.each(untouched)("leaves $name unchanged", async ({ user, at }) => {
    const t = setup();
    await t.svc.onFaultDetected(detected(user, "1", at), T0);
    const before = t.only(user);
    const audits = t.store.audit(user).length;
    expect(await t.svc.onSpecialModeStarted(started(), T0)).toEqual({ waived: 0 });
    expect(t.only(user)).toEqual(before);
    expect(t.store.audit(user)).toHaveLength(audits);
  });

  it("never changes a final fault", async () => {
    const t = setup();
    await t.svc.onFaultDetected(detected(USER, "1"), T0);
    await t.svc.runJob(new Date(T0.getTime() + 30 * 24 * HOUR));
    const before = t.only();
    expect(before).toMatchObject({ status: "final", outcome: "kept" });
    expect(await t.svc.onSpecialModeStarted(started(), T0)).toEqual({ waived: 0 });
    expect(t.only()).toEqual(before);
  });

  it("changes nothing on a duplicate delivery", async () => {
    const t = setup();
    await t.svc.onFaultDetected(detected(USER, "1"), T0);
    await t.svc.onSpecialModeStarted(started(), T0);
    const fault = t.only();
    const audits = t.store.audit(USER).length;
    const events = t.events.length;
    expect(await t.svc.onSpecialModeStarted(started(), T0)).toEqual({ waived: 0 });
    expect(t.only()).toEqual(fault);
    expect(t.store.audit(USER)).toHaveLength(audits);
    expect(t.events).toHaveLength(events);
    expect(t.store.listSpecialPeriods(USER)).toHaveLength(1);
  });

  it("does not depend on the incident waiver setting", async () => {
    const t = setup({ ...DEFAULT_FAULT_SETTINGS, incidentWaiver: false });
    await t.svc.onFaultDetected(detected(USER, "1"), T0);
    expect(await t.svc.onSpecialModeStarted(started(), T0)).toEqual({ waived: 1 });
  });

  it("waives a fault being opened while the announcement is handled", async () => {
    const t = setup();
    await Promise.all([
      t.svc.onFaultDetected(detected(USER, "1"), T0),
      t.svc.onSpecialModeStarted(started(), T0),
    ]);
    expect(t.only()).toMatchObject({ outcome: "waived_system", waiver: "special_mode" });
  });
});

describe("a fault detected after the period was announced", () => {
  const cases = [
    { name: "inside the window", user: USER, at: 0, waiver: "special_mode" },
    { name: "after the window", user: USER, at: 2 * HOUR, waiver: null },
    { name: "of another user", user: OTHER, at: 0, waiver: null },
  ];
  it.each(cases)("$name: waiver $waiver", async ({ user, at, waiver }) => {
    const t = setup();
    await t.svc.onSpecialModeStarted(started(), T0);
    const res = await t.svc.onFaultDetected(detected(user, "1", at), T0);
    expect(t.only(user).waiver).toBe(waiver);
    expect(res.status).toBe(waiver ? "final" : "pending_reason");
    expect(t.events.map((e) => e.type)).toEqual([waiver ? "fault.final" : "fault.opened"]);
    expect(countsTowardWeek(t.only(user))).toBe(false);
  });
});

describe("delivery to the rules service", () => {
  const app = () =>
    createApp(config, { now: () => new Date(T0.getTime() + 2 * MIN), publish: () => undefined });

  it("accepts the event of schedule on its internal route", async () => {
    expect(parseEvent(started()).success).toBe(true);
    const a = app();
    const post = async (url: string, payload: object) => a.inject({ method: "POST", url, payload });
    await post("/events/fault-detected", detected(USER, "1"));
    const res = await post("/events/special-mode", started());
    expect(res.json()).toEqual({ ok: true, data: { waived: 1 } });
    await a.close();
  });

  it("refuses another event type on that route", async () => {
    const a = app();
    const res = await a.inject({
      method: "POST",
      url: "/events/special-mode",
      payload: detected(USER, "1"),
    });
    expect(res.statusCode).toBe(400);
    await a.close();
  });

  it("is consumed from the bus and waited for before a fault is finalised", () => {
    expect(EVENT_ROUTES["special_mode.started"]).toEqual(["/events/special-mode"]);
    expect(CONSUMER_GROUPS).toContainEqual({
      durable: "rules-special-mode",
      filter: "special_mode.started",
    });
    expect(specialModeDrainTarget("p")).toMatchObject({ durable: "rules-special-mode" });
  });
});
