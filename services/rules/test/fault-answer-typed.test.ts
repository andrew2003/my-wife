import { describe, expect, it } from "vitest";
import {
  AnswerFaultRequestSchema,
  AnswerFaultResponseSchema,
  EvidenceKindSchema,
  FaultTypeSchema,
  ListFaultsQuerySchema,
  ListFaultsResponseSchema,
  type EventEnvelope,
  type EvidenceKind,
  type FaultType,
} from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";
import { InMemoryFaultStore } from "../src/fault";
import { ACCEPTED_EVIDENCE_KINDS } from "../src/evidence";
import en from "../src/locales/en.json";
import vi from "../src/locales/vi.json";

const USER = "11111111-1111-4111-8111-111111111111";
const T0 = new Date("2026-11-26T03:00:00.000Z");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("x")]);
const FILE = { name: "a.png", mimeType: "image/png", dataBase64: PNG.toString("base64") };

async function build(type: FaultType = "no_face", readKind: EvidenceKind = "call_log") {
  const faultStore = new InMemoryFaultStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    faultStore,
    now: () => T0,
    evidenceSealKey: Buffer.alloc(32, 1),
    readEvidence: async () => ({
      kind: readKind,
      startAt: T0.toISOString(),
      endAt: null,
      timeText: "03:00",
      timeSource: "content",
      text: "log 03:00",
      contentMatches: true,
    }),
  });
  const env = {
    id: "44444444-4444-4444-8444-444444444444",
    type: "fault.detected",
    userId: USER,
    occurredAt: T0.toISOString(),
    schemaVersion: 1,
    payload: {
      signalRef: "s1",
      type,
      occurredAt: T0.toISOString(),
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
    },
  } as EventEnvelope;
  await app.inject({ method: "POST", url: "/events/fault-detected", payload: env });
  return { app, faultStore, fault: faultStore.list(USER)[0]! };
}

const answer = (app: Awaited<ReturnType<typeof build>>["app"], id: string, payload: unknown) =>
  app.inject({
    method: "POST",
    url: `/faults/${id}/answer`,
    headers: { "x-user-id": USER },
    payload: payload as object,
  });

describe("POST /faults/:id/answer with a typed reason", () => {
  it("records a reason alone, stores it with an audit entry and parses with the schema", async () => {
    const { app, faultStore, fault } = await build();
    const res = await answer(app, fault.id, {
      reasonText: "  A meeting came up  ",
      evidenceKind: null,
      files: [],
    });
    expect(res.statusCode).toBe(200);
    const body = AnswerFaultResponseSchema.parse(res.json());
    expect(body.ok && body.data.fault).toMatchObject({
      status: "recorded",
      reasonText: "A meeting came up",
      evidenceKind: null,
      evidenceCount: 0,
    });
    const last = faultStore.audit(USER).at(-1)!;
    expect(last.action).toBe("fault.recorded");
    expect(last.detail).toMatchObject({ reasonText: "A meeting came up", evidenceKind: null });
  });

  it("moves to under_review with a reason, a kind and a file", async () => {
    const { app, faultStore, fault } = await build();
    const res = await answer(app, fault.id, {
      reasonText: "Phone call",
      evidenceKind: "call_log",
      files: [FILE],
    });
    expect(res.statusCode).toBe(200);
    const body = AnswerFaultResponseSchema.parse(res.json());
    expect(body.ok && body.data.fault).toMatchObject({
      status: "under_review",
      reasonText: "Phone call",
      evidenceKind: "call_log",
      evidenceCount: 1,
    });
    expect(faultStore.audit(USER).at(-1)!.detail).toMatchObject({
      reasonText: "Phone call",
      evidenceKind: "call_log",
      evidenceCount: 1,
    });
  });

  it.each(FaultTypeSchema.options.map((type) => [type] as const))(
    "refuses a kind the %s fault does not accept, and nothing changes",
    async (type) => {
      const kind = EvidenceKindSchema.options.find(
        (k) => !ACCEPTED_EVIDENCE_KINDS[type].includes(k),
      )!;
      const { app, faultStore, fault } = await build(type, kind);
      const auditBefore = faultStore.audit(USER).length;
      const res = await answer(app, fault.id, {
        reasonText: "reason",
        evidenceKind: kind,
        files: [FILE],
      });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({
        ok: false,
        error: { code: "rules.evidence_kind_not_accepted" },
      });
      expect(faultStore.list(USER)[0]).toEqual(fault);
      expect(faultStore.audit(USER)).toHaveLength(auditBefore);
    },
  );

  it.each([
    [
      "a blank reason",
      { reasonText: "   ", evidenceKind: null, files: [] },
      "rules.reason_required",
    ],
    [
      "a kind with no file",
      { reasonText: "x", evidenceKind: "call_log", files: [] },
      "rules.evidence_missing",
    ],
    [
      "a file that reads as another kind than chosen",
      { reasonText: "x", evidenceKind: "message", files: [FILE] },
      "rules.evidence_kind_not_accepted",
    ],
  ])("refuses %s with a typed code and leaves the fault", async (_n, payload, code) => {
    const { app, faultStore, fault } = await build();
    const res = await answer(app, fault.id, payload);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe(code);
    expect(faultStore.list(USER)[0]).toEqual(fault);
  });

  it.each([
    ["a file without a kind", { reasonText: "x", evidenceKind: null, files: [FILE] }],
    ["an unknown kind", { reasonText: "x", evidenceKind: "selfie", files: [FILE] }],
    ["no reason field", { evidenceKind: null, files: [] }],
    ["a reason over the limit", { reasonText: "x".repeat(2001), evidenceKind: null, files: [] }],
  ])("answers 400 for %s", async (_n, payload) => {
    const { app, fault } = await build();
    const res = await answer(app, fault.id, payload);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_request");
  });

  it("answers 404 for an unknown fault", async () => {
    const { app, fault } = await build();
    const missing = await answer(app, "00000000-0000-4000-8000-000000000000", {
      reasonText: "x",
      evidenceKind: null,
      files: [],
    });
    expect(missing.statusCode).toBe(404);
    expect(fault.status).toBe("pending_reason");
  });

  it("shows the points left silent and no reason on a fault awaiting one", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/faults", headers: { "x-user-id": USER } });
    const parsed = ListFaultsResponseSchema.parse(res.json());
    expect(parsed.ok && parsed.data.faults[0]).toMatchObject({
      status: "pending_reason",
      reasonText: null,
      evidenceCount: 0,
      evidenceKind: null,
    });
    expect(parsed.ok && parsed.data.faults[0]!.silentPoints).toBeGreaterThan(0);
  });

  it("has every new refusal code in both locales", () => {
    for (const code of ["rules.reason_required", "rules.evidence_missing", "rules.fault_final"]) {
      expect(en).toHaveProperty([code]);
      expect(vi).toHaveProperty([code]);
    }
  });
});

describe("request and list schemas", () => {
  it("validates the request", () => {
    expect(
      AnswerFaultRequestSchema.safeParse({ reasonText: "a", evidenceKind: null, files: [] })
        .success,
    ).toBe(true);
    expect(
      AnswerFaultRequestSchema.safeParse({ reasonText: "a", evidenceKind: null, files: [FILE] })
        .success,
    ).toBe(false);
  });

  it("returns nextCursor on more than one page and the query accepts it", async () => {
    const store = new InMemoryFaultStore();
    for (let n = 1; n <= 3; n++) {
      store.insertOnce(
        USER,
        {
          id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          type: "camera_off",
          occurredAt: `2026-11-0${n}T00:00:00.000Z`,
          signalRef: `sig-${n}`,
          reasonRef: null,
          weightSnapshot: 2,
          points: 2,
          status: "recorded",
          outcome: null,
          faultDeadline: "2026-12-01T00:00:00.000Z",
          waiver: null,
          systemCause: null,
          honestReason: false,
        } as never,
        { id: `a${n}` } as never,
      );
    }
    const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
      faultStore: store,
    });
    const get = (url: string) => app.inject({ method: "GET", url, headers: { "x-user-id": USER } });
    const first = ListFaultsResponseSchema.parse((await get("/faults?limit=2")).json());
    expect(first.ok && first.data.faults).toHaveLength(2);
    const cursor = first.ok ? first.data.nextCursor : null;
    expect(typeof cursor).toBe("string");
    expect(ListFaultsQuerySchema.safeParse({ limit: "2", cursor }).success).toBe(true);
    const second = ListFaultsResponseSchema.parse(
      (await get(`/faults?limit=2&cursor=${cursor}`)).json(),
    );
    expect(second.ok && second.data.nextCursor).toBeNull();
  });
});
