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
    endAt: null,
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

async function answered(t: ReturnType<typeof build>, type: FaultType, userId = USER) {
  await t.app.inject({
    method: "POST",
    url: "/events/fault-detected",
    payload: event(type, userId),
  });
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
    await t.app.runFaultJob!(later);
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
    await t.app.runFaultJob!(later);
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
});
