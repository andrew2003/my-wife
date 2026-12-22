import { afterEach, describe, expect, it, vi } from "vitest";
import { FaultTypeSchema, type EventEnvelope, type FaultType } from "@my-wife/contracts";
import { createApp, type RulesDeps } from "../src/app";
import type { RulesStores } from "../src/drizzle-stores";
import {
  ACCEPTED_EVIDENCE_KINDS,
  InMemoryEvidenceStore,
  type EvidenceReader,
} from "../src/evidence";
import { DEFAULT_FAULT_SETTINGS, InMemoryFaultStore } from "../src/fault";
import { startRulesJobs } from "../src/jobs";
import { createProductionDeps } from "../src/production";
import { config, detected, HOUR, iso, MIN, T0 } from "./fault-fixtures";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const REASON = "55555555-5555-4555-8555-555555555555";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("x")]);
const TYPES = FaultTypeSchema.options;

afterEach(() => vi.unstubAllGlobals());

const reader =
  (type: FaultType, startAt: string): EvidenceReader =>
  async () => ({
    kind: ACCEPTED_EVIDENCE_KINDS[type][0]!,
    startAt,
    // A late start is excused only by evidence covering the late period, not by one instant.
    endAt: type === "late_start" ? new Date(Date.parse(startAt) + HOUR).toISOString() : null,
    timeText: "stamp",
    timeSource: "content",
    text: "log stamp",
    contentMatches: true,
  });

const event = (type: FaultType, userId: string): EventEnvelope => {
  const base = detected(userId, `signal-${type}`);
  return { ...base, payload: { ...(base.payload as object), type } } as EventEnvelope;
};

/** The dependencies of the deployed container; only the outside world is replaced. */
function build(type: FaultType, startAt: string, overrides: RulesDeps = {}) {
  // Stands for identity and budget; identity holds no changed value, so defaults apply.
  vi.stubGlobal("fetch", async () => Response.json({ ok: true, data: { values: {} } }));
  const faultStore = new InMemoryFaultStore();
  const evidenceStore = new InMemoryEvidenceStore();
  const published: string[] = [];
  const bus = { pending: 0 };
  const nats = {
    isClosed: () => false,
    publish: (subject: string) => void published.push(subject),
    jetstreamManager: async () => ({
      consumers: {
        info: async () => ({
          num_pending: bus.pending,
          num_ack_pending: 0,
          ack_floor: { stream_seq: 0 },
        }),
      },
      streams: { getMessage: async () => ({ time: T0 }) },
    }),
  };
  const deps = createProductionDeps({
    config: { ...config, secretsMasterKey: Buffer.alloc(32, 7).toString("base64") },
    env: {},
    nats: nats as never,
    stores: { faultStore, evidenceStore } as unknown as RulesStores,
  });
  const app = createApp(config, {
    ...deps,
    nats: undefined,
    // No file reader is deployed yet; the upload needs one.
    readEvidence: reader(type, startAt),
    now: () => new Date(T0.getTime() + MIN),
    ...overrides,
  });
  return { app, faultStore, evidenceStore, published, bus };
}

async function answered(
  t: ReturnType<typeof build>,
  type: FaultType,
  userId = USER,
  sent = event(type, userId),
) {
  await t.app.inject({ method: "POST", url: "/events/fault-detected", payload: sent });
  const id = t.faultStore.list(userId)[0]!.id;
  const res = await t.app.inject({
    method: "POST",
    url: `/faults/${id}/answer`,
    headers: { "x-user-id": userId },
    payload: {
      reasonRef: REASON,
      files: [{ name: "a.png", mimeType: "image/png", dataBase64: PNG.toString("base64") }],
    },
  });
  expect(res.statusCode).toBe(200);
  expect(t.faultStore.list(userId)[0]!.status).toBe("under_review");
  return id;
}

const later = new Date(T0.getTime() + 2 * MIN);
const deadline = (t: ReturnType<typeof build>) =>
  new Date(t.faultStore.list(USER)[0]!.faultDeadline);

const upload = (t: ReturnType<typeof build>, id: string) =>
  t.app.inject({
    method: "POST",
    url: `/faults/${id}/answer`,
    headers: { "x-user-id": USER },
    payload: {
      reasonRef: REASON,
      files: [{ name: "b.png", mimeType: "image/png", dataBase64: PNG.toString("base64") }],
    },
  });

describe("evidence review in the deployed service", () => {
  it("reviews an answered fault on the tick of the deployed jobs", async () => {
    const t = build("no_face", iso(0));
    await answered(t, "no_face");
    const jobs = startRulesJobs(t.app, 10);
    try {
      await vi.waitFor(() => expect(t.faultStore.list(USER)[0]!.status).toBe("final"));
    } finally {
      await jobs.stop();
      await t.app.close();
    }
    expect(t.faultStore.list(USER)[0]).toMatchObject({ outcome: "accepted", points: 0 });
    expect(t.published.filter((s) => s.endsWith("fault.final"))).toHaveLength(1);
  });

  const full = (type: FaultType) => DEFAULT_FAULT_SETTINGS.weights[type];
  const cases = TYPES.flatMap((type) => [
    { type, name: "matching", startAt: iso(0), outcome: "accepted", points: 0 },
    { type, name: "unrelated", startAt: iso(-72 * HOUR), outcome: "kept", points: full(type) },
  ]);

  it.each(cases)("$type with $name evidence ends $outcome", async (c) => {
    const t = build(c.type, c.startAt);
    await answered(t, c.type);
    await t.app.runFaultJob!(c.outcome === "accepted" ? later : deadline(t));
    expect(t.faultStore.list(USER)[0]).toMatchObject({
      status: "final",
      outcome: c.outcome,
      points: c.points,
    });
    await t.app.close();
  });

  it("finishes a fault left under review long past its deadline", async () => {
    const t = build("no_face", iso(0));
    await answered(t, "no_face");
    await t.app.runFaultJob!(new Date(T0.getTime() + 30 * 24 * HOUR));
    expect(t.faultStore.list(USER)[0]).toMatchObject({ status: "final", outcome: "accepted" });
    await t.app.close();
  });

  it("retries a failed review on the next run and does not stop the other reviews", async () => {
    let down = true;
    const store = new InMemoryEvidenceStore();
    const list = store.listByFault.bind(store);
    store.listByFault = (userId, faultId) => {
      if (down && userId === USER) throw new Error("database unavailable");
      return list(userId, faultId);
    };
    const t = build("no_face", iso(0), { evidenceStore: store });
    await answered(t, "no_face", USER);
    await answered(t, "no_face", OTHER);
    await t.app.runFaultJob!(later);
    expect(t.faultStore.list(USER)[0]!.status).toBe("under_review");
    expect(t.faultStore.list(OTHER)[0]!.status).toBe("final");
    down = false;
    await t.app.runFaultJob!(later);
    expect(t.faultStore.list(USER)[0]).toMatchObject({ status: "final", outcome: "accepted" });
    await t.app.close();
  });

  it("never decides against the user when the stored files are gone", async () => {
    const t = build("no_face", iso(0));
    await answered(t, "no_face");
    for (const r of t.evidenceStore.all()) t.evidenceStore.delete(r.userId, r.id);
    await t.app.runFaultJob!(deadline(t));
    expect(t.faultStore.list(USER)[0]).toMatchObject({ status: "under_review", outcome: null });
    await t.app.close();
  });

  it("waits while the bus still holds an event that could waive the fault", async () => {
    const t = build("no_face", iso(0));
    await answered(t, "no_face");
    t.bus.pending = 1;
    await t.app.runFaultJob!(later);
    expect(t.faultStore.list(USER)[0]!.status).toBe("under_review");
    t.bus.pending = 0;
    await t.app.runFaultJob!(later);
    expect(t.faultStore.list(USER)[0]!.status).toBe("final");
    await t.app.close();
  });

  it("keeps a fault whose evidence does not match open for more until its deadline", async () => {
    let startAt = iso(-72 * HOUR);
    let now = new Date(T0.getTime() + MIN);
    const t = build("no_face", startAt, {
      readEvidence: (f, c) => reader("no_face", startAt)(f, c),
      now: () => now,
    });
    const id = await answered(t, "no_face");
    await t.app.runFaultJob!(new Date(deadline(t).getTime() - 1));
    expect(t.faultStore.list(USER)[0]).toMatchObject({ status: "under_review", outcome: null });

    startAt = iso(0);
    now = later;
    expect((await upload(t, id)).statusCode).toBe(200);
    expect(t.evidenceStore.all()).toHaveLength(2);
    expect(t.faultStore.audit(USER).filter((a) => a.action === "fault.under_review")).toHaveLength(
      2,
    );
    await t.app.runFaultJob!(later);
    expect(t.faultStore.list(USER)[0]).toMatchObject({
      status: "final",
      outcome: "accepted",
      points: 0,
    });
    await t.app.close();
  });

  it.each([
    { startAt: iso(-72 * HOUR), type: "no_face", outcome: "kept" },
    { startAt: iso(0), type: "late_start", outcome: "accepted" },
  ] as const)("finalises a $type fault as $outcome at the deadline", async (c) => {
    const t = build(c.type, c.startAt);
    await answered(t, c.type);
    await t.app.runFaultJob!(deadline(t));
    expect(t.faultStore.list(USER)[0]).toMatchObject({ status: "final", outcome: c.outcome });
    await t.app.close();
  });

  it("takes no more evidence from the deadline, also before the job ran", async () => {
    let now = new Date(T0.getTime() + MIN);
    const t = build("no_face", iso(-72 * HOUR), { now: () => now });
    const id = await answered(t, "no_face");
    now = deadline(t);
    const res = await upload(t, id);
    expect(res.json().error.code).toBe("rules.fault_final");
    expect(t.evidenceStore.all()).toHaveLength(1);
    await t.app.close();
  });

  // The fault is detected 27 seconds into a minute; a screenshot shows a time near it, not it.
  const seen = 27_000;
  const periods = [
    { type: "no_face", at: seen - 27_000, outcome: "accepted", name: "the minute it began in" },
    { type: "no_face", at: seen + 20_000, outcome: "accepted", name: "inside the period" },
    { type: "no_face", at: seen - 28_000, outcome: "kept", name: "the minute before" },
    { type: "no_face", at: seen + 5 * MIN, outcome: "kept", name: "long after" },
    { type: "tab_away", at: seen + 60_000, outcome: "accepted", name: "inside the period" },
    { type: "camera_off", at: seen + 25_000, outcome: "accepted", name: "inside the period" },
    { type: "heartbeat_lost", at: seen - 20_000, outcome: "accepted", name: "the same minute" },
    { type: "late_start", at: seen + 3 * MIN, outcome: "partly_accepted", name: "in the grace" },
    { type: "late_start", at: seen + 9 * MIN, outcome: "kept", name: "after the grace" },
  ] as const;

  it.each(periods)("$type evidence from $name ends $outcome", async (c) => {
    const point: EvidenceReader = async (f, context) => ({
      ...(await reader(c.type, iso(c.at))(f, context))!,
      endAt: null,
    });
    const t = build(c.type, iso(c.at), { readEvidence: point });
    const base = event(c.type, USER);
    const sent = { ...base, payload: { ...(base.payload as object), occurredAt: iso(seen) } };
    const id = await answered(t, c.type, USER, sent as EventEnvelope);
    await t.app.runFaultJob!(deadline(t));
    expect(t.faultStore.list(USER).find((f) => f.id === id)).toMatchObject({ outcome: c.outcome });
    await t.app.close();
  });

  it("uses the user's signal duration in force when the fault happened", async () => {
    const t = build("no_face", iso(seen + 4 * MIN));
    vi.stubGlobal("fetch", async () =>
      Response.json({ ok: true, data: { values: { "monitor.no_face_seconds": 600 } } }),
    );
    await answered(t, "no_face");
    await t.app.runFaultJob!(later);
    expect(t.faultStore.list(USER)[0]).toMatchObject({ status: "final", outcome: "accepted" });
    await t.app.close();
  });
});
