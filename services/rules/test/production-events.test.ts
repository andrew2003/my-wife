import { afterAll, describe, expect, it } from "vitest";
import { connectNats, jetstreamName, subject } from "@my-wife/service-kit";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createBudgetReaders, CycleNotFoundError } from "../src/budget-readers";
import {
  CONSUMER_GROUPS,
  specialModeDrainTarget,
  EVENT_ROUTES,
  deliverToRoutes,
  startRulesEventConsumers,
} from "../src/event-streams";
import { createDrainCheck } from "../src/fault-stream";
import { createUserSettingsReaders } from "../src/user-settings";
import { config, detected } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const WEEK = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
const NOW = new Date("2026-12-07T00:05:00.000Z");

const envelope = (type: string, payload: object, at = NOW.toISOString()): EventEnvelope =>
  ({
    id: `e-${type}`,
    type,
    userId: USER,
    occurredAt: at,
    schemaVersion: 1,
    payload,
  }) as EventEnvelope;

/** Stands for identity `GET /settings`. */
const identity = (values: Record<string, unknown>) => async () =>
  Response.json({ ok: true, data: { values } });

describe("every event the spec says rules consumes has a route", () => {
  it.each([
    "incident.declared",
    "incident.ended",
    "incident.cancelled",
    "week.closed",
    "overspend.detected",
    "penalty_savings.withdrawal_detected",
    "contract.signed",
    "cycle.opened",
    "cycle.closed",
    "receipt.parsed",
    "routine.late_detected",
  ])("%s", (type) => {
    expect(EVENT_ROUTES[type]?.length).toBeGreaterThan(0);
  });
  it("week.closed reaches both the penalty and the reward", () => {
    expect(EVENT_ROUTES["week.closed"]).toEqual([
      "/events/week-closed",
      "/events/week-closed-reward",
    ]);
  });
  it("every consumed event is stored by a consumer of the stream, receipts aside", () => {
    const filters = CONSUMER_GROUPS.map((g) => g.filter);
    for (const type of Object.keys(EVENT_ROUTES).filter((t) => t !== "receipt.parsed")) {
      const covered = filters.some(
        (f) => f === type || (f.endsWith(".*") && type.startsWith(f.slice(0, -1))),
      );
      expect(covered, type).toBe(true);
    }
  });
});

describe("deliverToRoutes", () => {
  it("handles week.closed once for the penalty and once for the reward", async () => {
    const app = await createApp(config, { now: () => NOW });
    const week = envelope("week.closed", {
      weekId: WEEK,
      firstDay: "2026-11-30",
      weekIndexInCycle: 1,
    });
    await deliverToRoutes(app, EVENT_ROUTES["week.closed"]!, JSON.stringify(week));
    const again = await app.inject({
      method: "POST",
      url: "/events/week-closed-reward",
      payload: week,
    });
    expect(again.json().data).toMatchObject({ weekId: WEEK, duplicate: true });
    await app.close();
  });
  it("sets aside an event the route refuses as invalid", async () => {
    const app = await createApp(config, { now: () => NOW });
    await expect(
      deliverToRoutes(app, ["/events/incident"], JSON.stringify({ x: 1 })),
    ).rejects.toThrow("invalid_event");
    await app.close();
  });
  it("sets an overspend of a cycle budget does not know aside as cycle_not_found, at once", async () => {
    const app = await createApp(config, {
      now: () => NOW,
      readWantList: async () => {
        throw new CycleNotFoundError("ghost");
      },
    });
    await expect(
      deliverToRoutes(
        app,
        EVENT_ROUTES["overspend.detected"]!,
        JSON.stringify(
          envelope("overspend.detected", {
            cycleId: "ghost",
            weekIndex: 1,
            categoryId: "c1",
            priority: "want",
            weeklyLimitVnd: 200_000,
            spentVnd: 250_000,
            excessVnd: 50_000,
          }),
        ),
      ),
    ).rejects.toThrow("cycle_not_found");
    await app.close();
  });
  it("records the penalty of an overspend in a closed cycle, read through budget's cycle route", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/budget/overview")) {
        return Response.json({
          ok: true,
          data: { cycle: { id: "current", sequence: 2 }, bankAccounts: [], categories: [] },
        });
      }
      return Response.json({
        ok: true,
        data: {
          cycle: { id: "closed-cycle", sequence: 1 },
          categories: [
            {
              category: { id: "c1", shortCode: "vui", priority: "want", wantOrder: 1 },
              cycleRemainingVnd: 80_000,
            },
          ],
        },
      });
    }) as never;
    const readers = createBudgetReaders({ budgetUrl: () => "http://budget", fetchFn });
    const app = await createApp(config, { now: () => NOW, ...readers });
    await deliverToRoutes(
      app,
      EVENT_ROUTES["overspend.detected"]!,
      JSON.stringify(
        envelope("overspend.detected", {
          cycleId: "closed-cycle",
          weekIndex: 1,
          categoryId: "c1",
          priority: "want",
          weeklyLimitVnd: 200_000,
          spentVnd: 250_000,
          excessVnd: 50_000,
        }),
      ),
    );
    expect(urls).toContain("http://budget/budget/cycles/closed-cycle");
    const list = await app.inject({
      method: "GET",
      url: "/penalties",
      headers: { "x-user-id": USER },
    });
    expect(JSON.stringify(list.json())).toContain("MW-PH-C01W1-VUI");
    await app.close();
  });
  it("an incident event reaches the waiver: a fault inside it ends waived, not with points", async () => {
    const at = "2026-11-26T03:00:00.000Z";
    const app = await createApp(config, { now: () => new Date(at) });
    await deliverToRoutes(
      app,
      EVENT_ROUTES["incident.declared"]!,
      JSON.stringify(
        envelope(
          "incident.declared",
          {
            incidentId: "77777777-7777-4777-8777-777777777777",
            startsAt: "2026-11-26T02:00:00.000Z",
            endsAt: "2026-11-26T05:00:00.000Z",
            scope: "all",
          },
          at,
        ),
      ),
    );
    await app.inject({
      method: "POST",
      url: "/events/fault-detected",
      payload: detected(USER, "s1", 0),
    });
    const list = (await app.inject({ url: "/faults", headers: { "x-user-id": USER } })).json();
    expect(list.data.faults[0]).toMatchObject({ status: "final", outcome: "waived_system" });
    await app.close();
  });
});

describe("createDrainCheck over several consumers", () => {
  const cutoff = new Date("2026-11-30T00:01:00.000Z");
  const fake = (state: Record<string, { pending: number; next?: Date }>) =>
    ({
      jetstreamManager: async () => ({
        consumers: {
          info: async (_s: string, durable: string) => ({
            num_pending: state[durable]!.pending,
            num_ack_pending: 0,
            ack_floor: { stream_seq: 1 },
          }),
        },
        streams: { getMessage: async () => ({ time: state["queued"]?.next }) },
      }),
    }) as never;
  const watched = [
    { stream: "A", durable: "a" },
    { stream: "B", durable: "b" },
  ];
  it("is drained only when every watched consumer is", async () => {
    const earlier = new Date("2026-11-29T00:00:00.000Z");
    const later = new Date("2026-12-01T00:00:00.000Z");
    expect(
      await createDrainCheck(fake({ a: { pending: 0 }, b: { pending: 0 } }), watched)(cutoff),
    ).toBe(true);
    expect(
      await createDrainCheck(
        fake({ a: { pending: 0 }, b: { pending: 1 }, queued: { pending: 0, next: earlier } }),
        watched,
      )(cutoff),
    ).toBe(false);
    expect(
      await createDrainCheck(
        fake({ a: { pending: 1 }, b: { pending: 0 }, queued: { pending: 0, next: later } }),
        watched,
      )(cutoff),
    ).toBe(true);
  });
});

describe("createUserSettingsReaders", () => {
  const readers = (values: Record<string, unknown>) =>
    createUserSettingsReaders({ identityUrl: () => "http://identity", fetchFn: identity(values) });
  it("reads the user's calendar and falls back to the registry default", async () => {
    expect(
      await readers({
        "calendar.time_zone": "America/New_York",
        "calendar.week_start_day": "sunday",
      }).readWeekCalendar(USER),
    ).toEqual({ timeZone: "America/New_York", weekStartDay: "sunday" });
    expect(await readers({}).readWeekCalendar(USER)).toEqual({
      timeZone: "Asia/Ho_Chi_Minh",
      weekStartDay: "monday",
    });
  });
  it("reads the weekly penalty, reward and trial settings of the user", async () => {
    const r = readers({
      "fault.thresholds": [{ points: 1, amountVnd: 7 }],
      "penalty.weekly_cap_vnd": 99,
      "reward.clean_streak_days": 14,
      "reward.unlock_amount_vnd": 123,
      "trial.weeks": 2,
      "trial.installments_k": 3,
    });
    expect(await r.readWeeklyPenaltySettings(USER, NOW)).toEqual({
      thresholds: [{ points: 1, amountVnd: 7 }],
      weeklyCapVnd: 99,
    });
    expect(await r.readRewardSettings(USER, NOW)).toMatchObject({
      cleanStreakDays: 14,
      unlockAmountVnd: 123,
    });
    expect(await r.readTrialSettings(USER)).toMatchObject({ weeks: 2, installmentsK: 3 });
  });
  it("throws when identity is down, so the event is redelivered", async () => {
    const r = createUserSettingsReaders({
      identityUrl: () => "http://identity",
      fetchFn: async () => new Response("no", { status: 500 }),
    });
    await expect(r.readWeekCalendar(USER)).rejects.toThrow();
  });
});

describe("week close at the user's week", () => {
  it("a fault's deadline is the close of the user's local week", async () => {
    const app = await createApp(config, {
      now: () => new Date("2026-11-26T03:00:00.000Z"),
      readWeekCalendar: async () => ({ timeZone: "Asia/Ho_Chi_Minh", weekStartDay: "monday" }),
    });
    await app.inject({
      method: "POST",
      url: "/events/fault-detected",
      payload: detected(USER, "s1", 0),
    });
    const list = (await app.inject({ url: "/faults", headers: { "x-user-id": USER } })).json();
    // Thursday 2026-11-26 03:00Z: the next Monday 00:00 in Ho Chi Minh City is Sunday 17:00Z.
    expect(list.data.faults[0].faultDeadline).toBe("2026-11-29T17:00:00.000Z");
    await app.close();
  });
  it("week.closed waits while the fault stream is not drained", async () => {
    let drained = false;
    const app = await createApp(config, {
      now: () => NOW,
      reasonsConsumedUpTo: async () => drained,
    });
    const week = envelope("week.closed", {
      weekId: WEEK,
      firstDay: "2026-11-30",
      weekIndexInCycle: 1,
    });
    const waiting = await app.inject({ method: "POST", url: "/events/week-closed", payload: week });
    expect(waiting.json().data.waiting).toBe(true);
    const waitingReward = await app.inject({
      method: "POST",
      url: "/events/week-closed-reward",
      payload: week,
    });
    expect(waitingReward.json().data.waiting).toBe(true);
    drained = true;
    await app.runFaultJob!(NOW);
    const done = await app.inject({
      method: "POST",
      url: "/events/week-closed-reward",
      payload: week,
    });
    expect(done.json().data).toMatchObject({ waiting: false, duplicate: true });
    await app.close();
  });
});

const url = process.env.NATS_URL;
const prefix = `t1081_${process.pid}_${Date.now()}`;
// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("rules events from the bus (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;
  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    for (const base of ["RULES_EVENTS", "RECEIPTS", "RULES_EVENTS_DEAD"]) {
      await jsm.streams.delete(jetstreamName(base, prefix)).catch(() => undefined);
    }
    await nats.drain();
  });
  it("delivers week.closed published while rules was down", async () => {
    nats = await connectNats(url!, "rules-test-1081");
    const app = await createApp(config, { now: () => NOW });
    const log = { warn: () => {}, error: () => {} };
    await (await startRulesEventConsumers({ nats, prefix, app, log })).stop();
    nats.publish(
      subject(prefix, "week.closed"),
      JSON.stringify(
        envelope("week.closed", { weekId: WEEK, firstDay: "2026-11-30", weekIndexInCycle: 1 }),
      ),
    );
    await nats.flush();
    const consumers = await startRulesEventConsumers({ nats, prefix, app, log });
    const seen = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/events/week-closed-reward",
          payload: envelope("week.closed", {
            weekId: WEEK,
            firstDay: "2026-11-30",
            weekIndexInCycle: 1,
          }),
        })
      ).json().data.duplicate;
    const deadline = Date.now() + 8_000;
    let found = await seen();
    while (!found && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      found = await seen();
    }
    await consumers.stop();
    await app.close();
    expect(found).toBe(true);
  });

  it("delivers special_mode.started published by schedule while rules was down", async () => {
    nats ??= await connectNats(url!, "rules-test-1081");
    const at = "2026-11-26T03:00:00.000Z";
    const app = await createApp(config, { now: () => new Date(at) });
    await app.inject({
      method: "POST",
      url: "/events/fault-detected",
      payload: detected(USER, "s1", 0),
    });
    const log = { warn: () => {}, error: () => {} };
    await (await startRulesEventConsumers({ nats, prefix, app, log })).stop();
    // `schedule` publishes on the core connection; the stream keeps it.
    nats.publish(
      subject(prefix, "special_mode.started"),
      JSON.stringify(
        envelope(
          "special_mode.started",
          {
            periodId: "period-1",
            kind: "travel",
            from: "2026-11-26T00:00:00.000Z",
            to: "2026-11-27T00:00:00.000Z",
            retroactive: false,
          },
          at,
        ),
      ),
    );
    await nats.flush();
    const drain = createDrainCheck(nats, [specialModeDrainTarget(prefix)]);
    expect(await drain(new Date(Date.now() + 60_000))).toBe(false);
    const consumers = await startRulesEventConsumers({ nats, prefix, app, log });
    const first = async () =>
      (await app.inject({ url: "/faults", headers: { "x-user-id": USER } })).json().data.faults[0];
    const deadline = Date.now() + 8_000;
    while ((await first()).status !== "final" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await consumers.stop();
    expect(await first()).toMatchObject({ outcome: "waived_system", waiver: "special_mode" });
    await app.close();
  });
});
