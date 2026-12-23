import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { createDrizzleStores } from "../src/drizzle-stores";
import { createFaultService, DEFAULT_FAULT_SETTINGS, InMemoryFaultStore } from "../src/fault";
import { createProductionDeps } from "../src/production";
import { config, detected, given, HOUR, iso, MIN, T0 } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(T0.getTime() + ms);
/** Well after the deadline of a fault detected at T0 and its arrival grace. */
const LATE = at(30 * DAY);

const specialMode: EventEnvelope = {
  id: "sm-1",
  type: "special_mode.started",
  userId: USER,
  occurredAt: iso(HOUR),
  schemaVersion: 1,
  payload: { periodId: "p1", kind: "sick", from: iso(-HOUR), to: iso(HOUR), retroactive: true },
} as EventEnvelope;

const incident: EventEnvelope = {
  id: "inc-1",
  type: "incident.declared",
  userId: USER,
  occurredAt: iso(HOUR),
  schemaVersion: 1,
  payload: { incidentId: "i1", startsAt: iso(-HOUR), endsAt: iso(HOUR), scope: "all" },
} as EventEnvelope;

type Queued = { event: EventEnvelope; storedAt: Date };

function setup() {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  const asked: Date[] = [];
  /** Waiver events published to `rules` and not yet consumed. */
  const bus = { queued: [] as Queued[], down: false };
  const svc = createFaultService({
    store,
    publish: (e) => void events.push(e),
    readSettings: async () => DEFAULT_FAULT_SETTINGS,
    reasonsConsumedUpTo: async () => true,
    waiversConsumedUpTo: async (upTo) => {
      asked.push(upTo);
      if (bus.down) throw new Error("bus down");
      return bus.queued.every((q) => q.storedAt.getTime() > upTo.getTime());
    },
  });
  const fault = () => store.list(USER)[0]!;
  const consume = async (now: Date) => {
    for (const { event } of bus.queued.splice(0)) {
      if (event.type === "special_mode.started") await svc.onSpecialModeStarted(event, now);
      else await svc.onIncidentEvent(event, now);
    }
  };
  return { svc, store, events, asked, bus, fault, consume };
}
type Ctx = ReturnType<typeof setup>;

const answers = [
  {
    name: "a ticket reason",
    answer: (c: Ctx) => c.svc.onReasonGiven(given(USER, "s1"), at(MIN)),
  },
  {
    name: "a card reason",
    answer: (c: Ctx) =>
      c.svc.answer(USER, c.fault().id, { reasonRef: "card", evidenceCount: 0 }, at(MIN)),
  },
  { name: "no reason", answer: async () => undefined },
];
const waivers = [
  { name: "special mode", event: specialMode, waiver: "special_mode" },
  { name: "incident", event: incident, waiver: "admin_incident" },
];
/** When the event reached the bus, also long after the fault's deadline. */
const stored = [
  { name: "before the deadline", storedAt: at(HOUR) },
  { name: "after the deadline, before the job", storedAt: at(29 * DAY) },
];

const cases = answers.flatMap((a) =>
  waivers.flatMap((w) =>
    stored.map((s) => ({
      ...a,
      ...w,
      ...s,
      name: `${w.name} queued ${s.name}, fault with ${a.name}`,
    })),
  ),
);

describe("a queued waiver covering a fault past its deadline", () => {
  it.each(cases)("is applied before the fault is final: $name", async (c) => {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    await c.answer(ctx);
    ctx.bus.queued.push({ event: c.event, storedAt: c.storedAt });

    expect((await ctx.svc.runJob(LATE)).settled).toBe(0);
    expect(ctx.fault().status).not.toBe("final");
    expect(ctx.events.map((e) => e.type)).not.toContain("fault.final");

    await ctx.consume(LATE);
    await ctx.svc.runJob(LATE);

    expect(ctx.fault()).toMatchObject({
      status: "final",
      outcome: "waived_system",
      waiver: c.waiver,
    });
    expect(ctx.store.audit(USER).at(-1)!.action).toBe("fault.waived_system");
    expect(ctx.events.filter((e) => e.type === "fault.final")).toHaveLength(1);
  });
});

describe("an answered fault and the bus", () => {
  async function answered() {
    const ctx = setup();
    await ctx.svc.onFaultDetected(detected(USER, "s1"), T0);
    await ctx.svc.onReasonGiven(given(USER, "s1"), at(MIN));
    return ctx;
  }

  it("is not finalised by a late card answer while a waiver is queued", async () => {
    const ctx = await answered();
    ctx.bus.queued.push({ event: specialMode, storedAt: at(HOUR) });
    const res = await ctx.svc.answer(
      USER,
      ctx.fault().id,
      { reasonRef: "card", evidenceCount: 0 },
      LATE,
    );
    expect(res).toEqual({ ok: false, error: "rules.fault_final" });
    expect(ctx.fault().status).toBe("recorded");
  });

  it("stays open while the bus cannot be asked, and is settled afterwards", async () => {
    const ctx = await answered();
    ctx.bus.down = true;
    await ctx.svc.runJob(LATE);
    expect(ctx.fault().status).toBe("recorded");
    ctx.bus.down = false;
    await ctx.svc.runJob(LATE);
    expect(ctx.fault()).toMatchObject({ status: "final", outcome: "kept" });
  });

  it("is not held by a waiver event published after the job ran", async () => {
    const ctx = await answered();
    ctx.bus.queued.push({ event: specialMode, storedAt: at(31 * DAY) });
    await ctx.svc.runJob(LATE);
    expect(ctx.fault()).toMatchObject({ status: "final", outcome: "kept" });
    expect(ctx.asked).toEqual([LATE]);
  });

  it("is not asked about before the deadline", async () => {
    const ctx = await answered();
    await ctx.svc.runJob(at(2 * MIN));
    expect(ctx.asked).toEqual([]);
  });
});

describe("the incident waiver and a fault being opened", () => {
  const users = [
    { name: "a user with faults already", earlier: true },
    { name: "a user's first fault", earlier: false },
  ];
  it.each(users)("waives it: $name", async ({ earlier }) => {
    const store = new InMemoryFaultStore();
    const svc = createFaultService({ store });
    if (earlier) await svc.onFaultDetected(detected(USER, "old", -10 * DAY), T0);
    // Holds the insert, after the fault was checked against the incidents known then.
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inserting = new Promise<void>((r) => (reached = r));
    const insert = store.insertOnce.bind(store);
    store.insertOnce = ((...args: Parameters<typeof insert>) => {
      reached();
      return gate.then(() => insert(...args));
    }) as unknown as typeof store.insertOnce;

    const opening = svc.onFaultDetected(detected(USER, "s1"), T0);
    await inserting;
    const declaring = svc.onIncidentEvent(incident, T0);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([opening, declaring]);

    expect(store.findBySignal(USER, "s1")).toMatchObject({
      status: "final",
      outcome: "waived_system",
      waiver: "admin_incident",
    });
  });
});

describe("wiring", () => {
  it("the app's fault job waits for queued waivers", async () => {
    let drained = false;
    let now = T0;
    const store = new InMemoryFaultStore();
    const app = await createApp(config, {
      now: () => now,
      faultStore: store,
      reasonsConsumedUpTo: async () => true,
      waiversConsumedUpTo: async () => drained,
    });
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    await post("/events/fault-detected", detected(USER, "s1"));
    await post("/events/reason-given", given(USER, "s1"));
    now = LATE;
    await app.runFaultJob!(now);
    expect(store.list(USER)[0]!.status).toBe("recorded");
    drained = true;
    await app.runFaultJob!(now);
    expect(store.list(USER)[0]!.status).toBe("final");
    await app.close();
  });

  it("the deployed service watches the incident and special-mode consumers", async () => {
    const watched: string[] = [];
    const nats = {
      isClosed: () => false,
      publish: () => undefined,
      jetstreamManager: async () => ({
        consumers: {
          info: async (stream: string, durable: string) => {
            watched.push(`${stream}/${durable}`);
            return { num_pending: 0, num_ack_pending: 0, ack_floor: { stream_seq: 0 } };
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
    expect(await deps.waiversConsumedUpTo!(T0)).toBe(true);
    expect(watched.map((w) => w.split("/")[1])).toEqual(["rules-incident", "rules-special-mode"]);
  });
});
