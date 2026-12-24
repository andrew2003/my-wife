/** #1644 (ADR 0153): `routine.late_withdrawn` takes back a wake fault. */
import { afterAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, jetstreamName, subject } from "@my-wife/service-kit";
import { createApp } from "../src/app";
import {
  CONSUMER_GROUPS,
  EVENT_ROUTES,
  routineDrainTarget,
  startRulesEventConsumers,
} from "../src/event-streams";
import { createDrizzleStores } from "../src/drizzle-stores";
import { InMemoryFaultStore, type FaultStore } from "../src/fault";
import { createProductionDeps } from "../src/production";
import { config } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const DAY = "2026-11-26";
const WEEK = "33333333-3333-4333-8333-333333333333";
const at = (time: string) => new Date(`${DAY}T${time}.000Z`);
/** After the default week close of the fault's week. */
const NEXT_WEEK = new Date("2026-11-30T01:00:00.000Z");

const PAYLOAD = {
  routine: "wake",
  faultType: "wake_late",
  occurredAt: at("06:16:00").toISOString(),
  minutesLate: 16,
};

const envelope = (type: string, id: string, payload: object): EventEnvelope =>
  ({
    id,
    type,
    userId: USER,
    occurredAt: at("06:30:00").toISOString(),
    schemaVersion: 1,
    payload,
  }) as EventEnvelope;
const report = envelope("routine.late_detected", "late-1", { ...PAYLOAD, weight: 8 });
const withdrawal = envelope("routine.late_withdrawn", "withdrawn-1", PAYLOAD);
const weekClosed = envelope("week.closed", "week-1", {
  weekId: WEEK,
  firstDay: "2026-11-23",
  weekIndexInCycle: 1,
});

function setup(deps: Partial<Parameters<typeof createApp>[1]> = {}) {
  const faultStore = new InMemoryFaultStore();
  const published: EventEnvelope[] = [];
  let now = at("06:30:00");
  const app = createApp(config, {
    faultStore,
    now: () => now,
    publish: (e) => void published.push(e),
    askReason: async () => at("06:21:00"),
    ...deps,
  });
  const post = async (url: string, payload: object, when?: Date) => {
    if (when) now = when;
    return app.inject({ method: "POST", url, payload });
  };
  return {
    app,
    faultStore,
    published,
    post,
    report: () => post("/events/routine-late", report),
    withdraw: (when?: Date) => post("/events/routine-withdrawn", withdrawal, when),
    job: async (when: Date) => {
      now = when;
      await app.runFaultJob!(when);
    },
    faults: () => faultStore.list(USER),
    audits: (action: string) => faultStore.audit(USER).filter((r) => r.action === action),
    ofType: (type: string) => published.filter((e) => e.type === type),
  };
}

type Setup = ReturnType<typeof setup>;

async function move(store: FaultStore, to: "recorded" | "under_review") {
  const [f] = await store.list(USER);
  await store.transition(
    USER,
    f!.id,
    [f!.status],
    to,
    {
      id: `move-${to}`,
      faultId: f!.id,
      action: `fault.${to}`,
      at: at("06:25:00").toISOString(),
      detail: {},
    },
    { points: 8 },
  );
}

describe("an open fault is withdrawn", () => {
  it.each([
    { name: "pending_reason", prepare: async (_s: Setup) => {} },
    { name: "recorded", prepare: (s: Setup) => move(s.faultStore, "recorded") },
    { name: "under_review", prepare: (s: Setup) => move(s.faultStore, "under_review") },
  ])("$name: final, waived_system, with audit and event", async ({ prepare }) => {
    const s = setup();
    await s.report();
    await prepare(s);
    const res = await s.withdraw();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ outcome: "waived" });
    expect(s.faults()).toHaveLength(1);
    expect(s.faults()[0]).toMatchObject({
      status: "final",
      outcome: "waived_system",
      waiver: "misread",
      systemCause: "late_withdrawn:withdrawn-1",
      points: 8,
    });
    expect(s.audits("fault.waived_system")).toHaveLength(1);
    expect(s.audits("fault.waived_system")[0]!.detail).toMatchObject({
      sourceEventId: "withdrawn-1",
    });
    expect(s.ofType("fault.final").map((e) => e.payload)).toEqual([
      expect.objectContaining({ outcome: "waived_system", cause: "misread" }),
    ]);
  });

  it("is not counted by the week's penalty or the clean week", async () => {
    const s = setup();
    await s.report();
    await move(s.faultStore, "recorded");
    await s.withdraw();
    await s.job(NEXT_WEEK);
    const penalty = await s.post("/events/week-closed", weekClosed);
    expect(penalty.json().data).toMatchObject({ points: 0, issuedVnd: 0, penaltyId: null });
    const reward = await s.post("/events/week-closed-reward", weekClosed);
    expect(reward.json().data).toMatchObject({ clean: true, waiting: false });
  });

  it("changes nothing when delivered again", async () => {
    const s = setup();
    await s.report();
    await s.withdraw();
    const res = await s.withdraw();
    expect(res.json().data).toEqual({ outcome: "already_excluded" });
    await s.report();
    expect(s.faults()).toHaveLength(1);
    expect(s.audits("fault.waived_system")).toHaveLength(1);
    expect(s.ofType("fault.final")).toHaveLength(1);
  });
});

describe("a withdrawal that arrives before its report", () => {
  it("leaves one waived fault that the report does not reopen", async () => {
    const s = setup();
    expect((await s.withdraw()).json().data).toEqual({ outcome: "waived" });
    expect((await s.report()).json().data).toEqual({ status: "final", duplicate: true });
    await s.job(NEXT_WEEK);
    expect(s.faults()).toHaveLength(1);
    expect(s.faults()[0]).toMatchObject({
      status: "final",
      outcome: "waived_system",
      waiver: "misread",
      systemCause: "late_withdrawn:withdrawn-1",
    });
    expect(s.audits("fault.waived_system")).toHaveLength(1);
    expect(s.ofType("fault.opened")).toHaveLength(0);
    const penalty = await s.post("/events/week-closed", weekClosed);
    expect(penalty.json().data).toMatchObject({ points: 0, penaltyId: null });
  });
});

describe("a fault that is final already is never changed (spec 12 section 2)", () => {
  it("keeps the fault and the week's penalty, and records the late withdrawal once", async () => {
    const s = setup();
    await s.report();
    // The question went out, so the silent fault counts at the week close.
    await s.job(at("06:31:00"));
    await s.job(NEXT_WEEK);
    const before = { ...s.faults()[0]! };
    expect(before).toMatchObject({ status: "final", outcome: "kept", points: 8 });
    const penalty = (await s.post("/events/week-closed", weekClosed)).json().data;

    const res = await s.withdraw();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ outcome: "too_late" });
    await s.withdraw();

    expect(s.faults()).toEqual([before]);
    expect(s.audits("fault.withdrawal_too_late")).toHaveLength(1);
    expect(s.audits("fault.withdrawal_too_late")[0]!.detail).toMatchObject({
      sourceEventId: "withdrawn-1",
      points: 8,
    });
    const again = (await s.post("/events/week-closed", weekClosed)).json().data;
    expect(again).toMatchObject({ points: penalty.points, penaltyId: penalty.penaltyId });
    expect(s.ofType("fault.final")).toHaveLength(1);
  });
});

describe("a withdrawal that cannot name a fault is refused", () => {
  it.each([
    {
      name: "routine_missed, which is named by the report's id",
      event: envelope("routine.late_withdrawn", "w", {
        ...PAYLOAD,
        routine: "meal",
        faultType: "routine_missed",
      }),
    },
    {
      name: "a fault type that is not the routine's",
      event: envelope("routine.late_withdrawn", "w", { ...PAYLOAD, routine: "meal" }),
    },
    { name: "another event type", event: report },
  ])("$name", async ({ event }) => {
    const s = setup();
    const res = await s.post("/events/routine-withdrawn", event);
    expect(res.statusCode).toBe(400);
    expect(s.faults()).toEqual([]);
  });
});

describe("a queued withdrawal holds the fault open", () => {
  it("does not finalise a fault that has its reason while the consumer is behind", async () => {
    let drained = false;
    const s = setup({ withdrawalsConsumedUpTo: async () => drained });
    await s.report();
    const [f] = await s.faultStore.list(USER);
    await s.app.inject({
      method: "POST",
      url: `/faults/${f!.id}/answer`,
      headers: { "x-user-id": USER },
      payload: { reasonText: "alarm did not ring" },
    });
    await move(s.faultStore, "recorded");
    await s.job(NEXT_WEEK);
    expect(s.faults()[0]!.status).toBe("recorded");
    drained = true;
    await s.job(NEXT_WEEK);
    expect(s.faults()[0]!.status).toBe("final");
  });

  it("is checked against the routine consumer in production", async () => {
    const asked: string[] = [];
    const nats = {
      jetstreamManager: async () => ({
        consumers: {
          info: async (_stream: string, durable: string) => {
            asked.push(durable);
            return { num_pending: 0, num_ack_pending: 0 };
          },
        },
      }),
    };
    const deps = createProductionDeps({
      config: { ...config, natsSubjectPrefix: "" },
      env: {},
      nats: nats as never,
      stores: createDrizzleStores({} as never),
    });
    expect(await deps.withdrawalsConsumedUpTo!(NEXT_WEEK)).toBe(true);
    expect(asked).toEqual([routineDrainTarget("").durable]);
  });
});

describe("the bus keeps withdrawals for rules", () => {
  it("routes them through the durable consumer of the reports", () => {
    expect(EVENT_ROUTES["routine.late_withdrawn"]).toEqual(["/events/routine-withdrawn"]);
    expect(CONSUMER_GROUPS).toContainEqual({
      durable: "rules-routine",
      filter: "routine.late_withdrawn",
    });
  });
});

const url = process.env.NATS_URL;
const prefix = `t1644_${process.pid}_${Date.now()}`;
// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("a withdrawal from the bus (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;
  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    for (const base of ["RULES_EVENTS", "RECEIPTS", "RULES_EVENTS_DEAD"]) {
      await jsm.streams.delete(jetstreamName(base, prefix)).catch(() => undefined);
    }
    await nats.drain();
  });

  it("is stored while rules is down, on a consumer that already existed", async () => {
    nats = await connectNats(url!, "rules-test-1644");
    const s = setup();
    const log = { warn: () => {}, error: () => {} };
    // A deployment from before this event: the durable filters the report alone.
    const jsm = await nats.jetstreamManager();
    await (await startRulesEventConsumers({ nats, prefix, app: s.app, log })).stop();
    const stream = jetstreamName("RULES_EVENTS", prefix);
    await jsm.consumers.delete(stream, "rules-routine");
    await jsm.consumers.add(stream, {
      durable_name: "rules-routine",
      filter_subject: subject(prefix, "routine.late_detected"),
      ack_policy: "explicit" as never,
      deliver_policy: "all" as never,
      ack_wait: 60_000_000_000,
      max_deliver: -1,
    });
    nats.publish(subject(prefix, "routine.late_detected"), JSON.stringify(report));
    nats.publish(subject(prefix, "routine.late_withdrawn"), JSON.stringify(withdrawal));
    await nats.flush();

    const consumers = await startRulesEventConsumers({ nats, prefix, app: s.app, log });
    const deadline = Date.now() + 8_000;
    while (s.faults()[0]?.status !== "final" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await consumers.stop();
    expect(s.faults()).toHaveLength(1);
    expect(s.faults()[0]).toMatchObject({ outcome: "waived_system", waiver: "misread" });
  });
});
