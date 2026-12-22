import { describe, expect, it } from "vitest";
import { parseEvent, type EventEnvelope, type FaultType } from "@my-wife/contracts";
import { createApp } from "../src/app";
import {
  createEvidenceService,
  faultSpan,
  InMemoryEvidenceStore,
  reviewEvidence,
} from "../src/evidence";
import {
  createFaultService,
  DEFAULT_FAULT_SETTINGS,
  InMemoryFaultStore,
  toPublicFault,
} from "../src/fault";
import { config, detected, iso, MIN, T0 } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const at = (min: number) => new Date(T0.getTime() + min * MIN);

/** `end`: minutes after the start; null is still going; absent is an event without the field. */
type Case = {
  name: string;
  type: FaultType;
  end: number | null | undefined;
  /** Evidence period, minutes after the start of the signal. */
  evidence: [number, number];
  outcome: "accepted" | "partly_accepted" | "kept";
};

const CASES: Case[] = [
  {
    name: "inside the real period",
    type: "no_face",
    end: 30,
    evidence: [20, 20],
    outcome: "accepted",
  },
  { name: "at the real end", type: "tab_away", end: 30, evidence: [30, 30], outcome: "accepted" },
  { name: "after the real end", type: "no_face", end: 30, evidence: [31, 31], outcome: "kept" },
  { name: "before the start", type: "camera_off", end: 30, evidence: [-2, -2], outcome: "kept" },
  {
    name: "while still going",
    type: "camera_off",
    end: null,
    evidence: [40, 40],
    outcome: "accepted",
  },
  {
    name: "after the review time",
    type: "camera_off",
    end: null,
    evidence: [61, 61],
    outcome: "kept",
  },
  {
    name: "old event, after the lower bound",
    type: "no_face",
    end: undefined,
    evidence: [20, 20],
    outcome: "kept",
  },
  {
    name: "late start, inside the period",
    type: "late_start",
    end: 40,
    evidence: [30, 30],
    outcome: "partly_accepted",
  },
  // Covering the grace, as before: a longer real period never asks for more cover.
  {
    name: "late start, covers the grace",
    type: "late_start",
    end: 40,
    evidence: [0, 5],
    outcome: "accepted",
  },
];

const fault = (type: FaultType, end: number | null | undefined) => ({
  type,
  occurredAt: iso(0),
  ...(end === undefined ? {} : { signalEnd: end === null ? null : iso(end * MIN) }),
});

describe("the evidence period of a monitor fault", () => {
  it.each(CASES)("$type $name: $outcome", ({ type, end, evidence, outcome }) => {
    const span = faultSpan(fault(type, end), DEFAULT_FAULT_SETTINGS, at(60));
    const kind =
      type === "tab_away" ? "work_app" : type === "camera_off" ? "device_error" : "message";
    const result = reviewEvidence(
      {
        type,
        weightSnapshot: 10,
        timeSpan: span,
        recordedFacts: {},
        evidence: [
          { kind, startAt: at(evidence[0]), endAt: at(evidence[1]), contentMatches: true },
        ],
      },
      DEFAULT_FAULT_SETTINGS,
    );
    expect(result.outcome).toBe(outcome);
  });

  it("is never shorter than the time the signal had to last", () => {
    const span = faultSpan(fault("late_start", 2), DEFAULT_FAULT_SETTINGS, at(60));
    expect(span.to).toEqual(at(5));
  });
});

const ended = (signalRef: string, min: number): EventEnvelope =>
  ({
    id: `ended-${signalRef}-${min}`,
    type: "fault.signal_ended",
    userId: USER,
    occurredAt: iso(min * MIN),
    schemaVersion: 1,
    payload: { signalRef, endedAt: iso(min * MIN) },
  }) as EventEnvelope;

async function service() {
  const store = new InMemoryFaultStore();
  const app = await createApp(config, { faultStore: store, now: () => at(1) });
  const post = (url: string, payload: EventEnvelope) =>
    app.inject({ method: "POST", url, payload });
  const open = (end?: number | null) => {
    const event = detected(USER, "s1");
    return post("/events/fault-detected", {
      ...event,
      payload: {
        ...(event.payload as object),
        ...(end === undefined ? {} : { signalEndedAt: end === null ? null : iso(end * MIN) }),
      },
    } as EventEnvelope);
  };
  const end = (min: number) => post("/events/fault-signal-ended", ended("s1", min));
  const entry = () => store.list(USER)[0]!;
  return { store, open, end, entry };
}

describe("fault.signal_ended", () => {
  it("accepts the contract events, old and new", () => {
    expect(parseEvent(ended("s1", 5)).success).toBe(true);
    expect(parseEvent(detected(USER, "s1")).success).toBe(true);
  });

  it("keeps the end sent with the fault", async () => {
    const s = await service();
    await s.open(30);
    expect(s.entry().signalEnd).toBe(iso(30 * MIN));
  });

  it.each([undefined, null])("sets the end of a fault opened with %s, once", async (opened) => {
    const s = await service();
    await s.open(opened);
    expect((await s.end(30)).statusCode).toBe(200);
    expect((await s.end(90)).statusCode).toBe(200);
    expect(s.entry().signalEnd).toBe(iso(30 * MIN));
    expect(s.entry().status).toBe("pending_reason");
    expect(s.store.audit(USER).filter((a) => a.action === "fault.signal_ended")).toHaveLength(1);
    expect(toPublicFault(s.entry())).not.toHaveProperty("signalEnd");
  });

  it("asks to be delivered again while its fault is unknown", async () => {
    const s = await service();
    expect((await s.end(30)).statusCode).toBe(409);
  });

  it("never changes a final fault", async () => {
    const s = await service();
    const event = detected(USER, "s1");
    await s.open(null);
    await s.store.transition(
      USER,
      s.entry().id,
      ["pending_reason"],
      "final",
      { id: "a", faultId: s.entry().id, action: "fault.final", at: event.occurredAt, detail: {} },
      {},
    );
    expect((await s.end(30)).statusCode).toBe(200);
    expect(s.entry().signalEnd).toBeNull();
  });
});

describe("the review of stored evidence", () => {
  it.each([
    { name: "still going", end: null, outcome: "accepted" },
    { name: "ended before the evidence", end: iso(20 * MIN), outcome: "kept" },
    { name: "ended after the evidence", end: iso(50 * MIN), outcome: "accepted" },
  ])("$name: $outcome", async ({ end, outcome }) => {
    const faultStore = new InMemoryFaultStore();
    const faults = createFaultService({ store: faultStore });
    const event = detected(USER, "s1");
    await faults.onFaultDetected(
      {
        ...event,
        payload: { ...(event.payload as object), signalEndedAt: end },
      } as EventEnvelope,
      at(1),
    );
    const evidence = createEvidenceService({
      faults,
      faultStore,
      store: new InMemoryEvidenceStore(),
      sealKey: Buffer.alloc(32, 7),
      reader: async () => ({
        kind: "device_error",
        startAt: iso(40 * MIN),
        endAt: null,
        timeText: "stamp",
        timeSource: "content",
        text: "stamp",
        contentMatches: true,
      }),
    });
    const id = faultStore.list(USER)[0]!.id;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await evidence.submit(
      USER,
      id,
      { reasonRef: "r", files: [{ name: "a.png", mimeType: "image/png", bytes: png }] },
      at(60),
    );
    // Past the deadline every review finishes the fault.
    await evidence.reviewPending(new Date(faultStore.list(USER)[0]!.faultDeadline));
    expect(faultStore.list(USER)[0]!.outcome).toBe(outcome);
  });
});
