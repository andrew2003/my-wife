import { describe, expect, it } from "vitest";
import { FaultEntrySchema, type EventEnvelope, type EventPayload } from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  createFaultService,
  toPublicFault,
  type FaultSettings,
} from "../src/fault";
import { askAtOnce } from "./fault-fixtures";

// Issue 1604: a ticket opens some time after the fact it is about (a late start opens only once
// the grace period is over), so the time to answer does not count from the fact. It counts from the
// delivery of the question (issue 1610); here each one is delivered as its ticket opens.

const USER = "11111111-1111-4111-8111-111111111111";
const S = 1000;
const MIN = 60 * S;
// Thursday 2026-11-26 03:00 UTC, the start of the block or the start of the signal.
const T0 = new Date("2026-11-26T03:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const SILENT = DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds * S;

type Detected = EventPayload<"fault.detected">;

/** The event as `monitor` sends it: the envelope carries the time the ticket opened. */
const ticket = (
  type: Detected["type"],
  openedMs: number,
  over: Partial<Detected> = {},
): EventEnvelope =>
  ({
    id: "fault-detected-sig-1",
    type: "fault.detected",
    userId: USER,
    occurredAt: at(openedMs).toISOString(),
    schemaVersion: 1,
    payload: {
      signalRef: "sig-1",
      type,
      occurredAt: T0.toISOString(),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
      ...over,
    },
  }) as EventEnvelope;

function setup(settings: Partial<FaultSettings> = {}) {
  const store = new InMemoryFaultStore();
  const events: EventEnvelope[] = [];
  const svc = askAtOnce(
    createFaultService({
      store,
      publish: (e) => void events.push(e),
      readSettings: async () => ({ ...DEFAULT_FAULT_SETTINGS, ...settings }),
    }),
  );
  return { svc, store, events, only: () => store.list(USER)[0]! };
}

describe("the time to answer a question delivered at once", () => {
  const cases = [
    { name: "late start, default grace and silence", type: "late_start", opened: 5 * MIN },
    { name: "late start, the job ran late", type: "late_start", opened: 40 * MIN },
    { name: "late start, longer grace set by the user", type: "late_start", opened: 20 * MIN },
    { name: "lost heartbeat scored as camera_off", type: "camera_off", opened: 30 * S },
    { name: "no face", type: "no_face", opened: 2 * MIN },
    { name: "tab away", type: "tab_away", opened: 10 * MIN },
    { name: "a shorter silence set by the user", type: "late_start", opened: 5 * MIN, silent: 60 },
    { name: "a longer silence set by the user", type: "late_start", opened: 5 * MIN, silent: 900 },
  ] as const;

  it.each(cases)("$name", async (c) => {
    const silent = "silent" in c ? c.silent : DEFAULT_FAULT_SETTINGS.urgentSilentAfterSeconds;
    const { svc, only, events } = setup({ urgentSilentAfterSeconds: silent });
    await svc.onFaultDetected(ticket(c.type, c.opened), at(c.opened));

    for (const ms of [c.opened, c.opened + silent * S - 1]) {
      expect(await svc.runJob(at(ms))).toEqual({ timedOut: 0, settled: 0 });
      expect(only()).toMatchObject({ status: "pending_reason", points: 0 });
    }
    expect(events.map((e) => e.type)).toEqual(["fault.opened"]);

    expect(await svc.runJob(at(c.opened + silent * S))).toEqual({ timedOut: 1, settled: 0 });
    expect(only()).toMatchObject({
      status: "recorded",
      points: DEFAULT_FAULT_SETTINGS.weights[c.type],
    });
  });

  it("counts from the delivery, not from when the report was consumed", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(ticket("late_start", 5 * MIN), at(60 * MIN));
    await svc.runJob(at(60 * MIN));
    expect(only().status).toBe("recorded");
  });

  it("never counts from before the fact", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(ticket("no_face", -10 * MIN), T0);
    await svc.runJob(at(SILENT - 1));
    expect(only().status).toBe("pending_reason");
    await svc.runJob(at(SILENT));
    expect(only().status).toBe("recorded");
  });

  it("is kept when the event is delivered again with a later time", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(ticket("late_start", 5 * MIN), at(5 * MIN));
    await svc.onFaultDetected(ticket("late_start", 9 * MIN), at(9 * MIN));
    await svc.runJob(at(5 * MIN + SILENT));
    expect(only().status).toBe("recorded");
  });

  it("an answer within the time is recorded with the honest multiplier", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(ticket("late_start", 5 * MIN), at(5 * MIN));
    await svc.runJob(at(6 * MIN));
    await svc.onReasonGiven(
      {
        id: "reason-given-t1",
        type: "reason.given",
        userId: USER,
        occurredAt: at(7 * MIN).toISOString(),
        schemaVersion: 1,
        payload: {
          ticketId: "t1",
          signalRef: "sig-1",
          kind: "restroom",
          givenAt: at(7 * MIN).toISOString(),
        },
      } as EventEnvelope,
      at(7 * MIN),
    );
    await svc.runJob(at(60 * MIN));
    expect(only()).toMatchObject({ status: "recorded", points: 1, reasonRef: "t1" });
  });

  it("a ticket under an outage is waived at once and never times out", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(
      ticket("late_start", 40 * MIN, { overlapsOutage: true }),
      at(40 * MIN),
    );
    expect(await svc.runJob(at(120 * MIN))).toEqual({ timedOut: 0, settled: 0 });
    expect(only()).toMatchObject({ status: "final", outcome: "waived_system" });
  });

  it("the delivery time is not part of the public fault", async () => {
    const { svc, only } = setup();
    await svc.onFaultDetected(ticket("late_start", 5 * MIN), at(5 * MIN));
    const shown = toPublicFault(only());
    expect(shown).not.toHaveProperty("askedAt");
    expect(FaultEntrySchema.strict().safeParse(shown).success).toBe(true);
  });

  it("a routine fault counts from when the question was delivered, not the late report", async () => {
    const store = new InMemoryFaultStore();
    const svc = createFaultService({ store, askReason: async () => at(20 * MIN) });
    const only = () => store.list(USER)[0]!;
    await svc.onRoutineLate(
      {
        id: "22222222-2222-4222-8222-222222222222",
        type: "routine.late_detected",
        userId: USER,
        occurredAt: at(10 * MIN).toISOString(),
        schemaVersion: 1,
        payload: {
          routine: "meal",
          faultType: "routine_missed",
          occurredAt: T0.toISOString(),
          minutesLate: 10,
        },
      } as EventEnvelope,
      at(10 * MIN),
    );
    await svc.runJob(at(10 * MIN + SILENT));
    expect(only().status).toBe("pending_reason");
    await svc.runJob(at(20 * MIN + SILENT - 1));
    expect(only().status).toBe("pending_reason");
    await svc.runJob(at(20 * MIN + SILENT));
    expect(only().status).toBe("recorded");
  });
});
