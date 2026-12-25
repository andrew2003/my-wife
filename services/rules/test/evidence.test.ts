import { describe, expect, it } from "vitest";
import type { EventEnvelope, EventPayload, FaultType } from "@my-wife/contracts";
import { DEFAULT_FAULT_SETTINGS, InMemoryFaultStore, createFaultService } from "../src/fault";
import {
  EvidenceNotReadError,
  ACCEPTED_EVIDENCE_KINDS,
  DEFAULT_EVIDENCE_SETTINGS,
  InMemoryEvidenceStore,
  createEvidenceService,
  reviewEvidence,
  type EvidenceKind,
  type EvidenceReader,
  type ExtractedEvidence,
} from "../src/evidence";
import en from "../src/locales/en.json";
import vi from "../src/locales/vi.json";

const USER = "11111111-1111-4111-8111-111111111111";
const REASON = "55555555-5555-4555-8555-555555555555";
const H = 3_600_000;
const T0 = new Date("2026-11-26T03:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const KEY = Buffer.alloc(32, 7);

const span = { from: at(0), to: at(30 * 60_000) };

describe("reviewEvidence (table)", () => {
  type Row = {
    name: string;
    type: FaultType;
    kind: EvidenceKind;
    start: number;
    end?: number | null;
    contentMatches?: boolean;
    calendarCoversSpan?: boolean;
    outcome: "accepted" | "partly_accepted" | "kept";
  };
  const MIN = 60_000;
  const rows: Row[] = [
    // no_face: time must match the period with no face
    {
      name: "no_face inside the span",
      type: "no_face",
      kind: "call_log",
      start: 10 * MIN,
      outcome: "accepted",
    },
    {
      name: "no_face after the span",
      type: "no_face",
      kind: "call_log",
      start: 3 * H,
      outcome: "kept",
    },
    {
      name: "no_face before the span",
      type: "no_face",
      kind: "message",
      start: -3 * H,
      outcome: "kept",
    },
    {
      name: "no_face interval overlapping",
      type: "no_face",
      kind: "message",
      start: -1 * H,
      end: 5 * MIN,
      outcome: "accepted",
    },
    {
      name: "no_face wrong kind",
      type: "no_face",
      kind: "device_error",
      start: 10 * MIN,
      outcome: "kept",
    },
    // late_start: evidence covers the late period
    {
      name: "late_start covers the span",
      type: "late_start",
      kind: "calendar",
      start: -1 * H,
      end: 2 * H,
      outcome: "accepted",
    },
    {
      name: "late_start covers part of the span",
      type: "late_start",
      kind: "calendar",
      start: 20 * MIN,
      end: 2 * H,
      outcome: "partly_accepted",
    },
    {
      name: "late_start a point inside the span",
      type: "late_start",
      kind: "message",
      start: 10 * MIN,
      outcome: "partly_accepted",
    },
    {
      name: "late_start does not overlap",
      type: "late_start",
      kind: "calendar",
      start: 5 * H,
      end: 6 * H,
      outcome: "kept",
    },
    {
      name: "late_start connected calendar disagrees",
      type: "late_start",
      kind: "calendar",
      start: -1 * H,
      end: 2 * H,
      calendarCoversSpan: false,
      outcome: "partly_accepted",
    },
    {
      name: "late_start workplace letter covers",
      type: "late_start",
      kind: "workplace_letter",
      start: -1 * H,
      end: 2 * H,
      outcome: "accepted",
    },
    // camera_off
    {
      name: "camera_off outage notice inside",
      type: "camera_off",
      kind: "outage_notice",
      start: 0,
      end: 1 * H,
      outcome: "accepted",
    },
    {
      name: "camera_off notice the day before",
      type: "camera_off",
      kind: "outage_notice",
      start: -24 * H,
      end: -23 * H,
      outcome: "kept",
    },
    {
      name: "camera_off device error inside",
      type: "camera_off",
      kind: "device_error",
      start: 5 * MIN,
      outcome: "accepted",
    },
    // heartbeat_lost follows camera_off
    {
      name: "heartbeat_lost device error inside",
      type: "heartbeat_lost",
      kind: "device_error",
      start: 5 * MIN,
      outcome: "accepted",
    },
    // tab_away: time inside the period and the content is the work of the block
    {
      name: "tab_away inside, content matches",
      type: "tab_away",
      kind: "work_app",
      start: 10 * MIN,
      contentMatches: true,
      outcome: "accepted",
    },
    {
      name: "tab_away inside, content differs",
      type: "tab_away",
      kind: "work_app",
      start: 10 * MIN,
      contentMatches: false,
      outcome: "kept",
    },
    {
      name: "tab_away outside, content matches",
      type: "tab_away",
      kind: "work_app",
      start: 2 * H,
      contentMatches: true,
      outcome: "kept",
    },
    // wake_late: capture time at or before wake time plus grace
    {
      name: "wake_late photo taken before the deadline",
      type: "wake_late",
      kind: "original_photo",
      start: -10 * MIN,
      outcome: "accepted",
    },
    {
      name: "wake_late photo taken exactly at the deadline",
      type: "wake_late",
      kind: "original_photo",
      start: 30 * MIN,
      outcome: "accepted",
    },
    {
      name: "wake_late photo taken after the deadline",
      type: "wake_late",
      kind: "original_photo",
      start: 31 * MIN,
      outcome: "kept",
    },
    {
      name: "wake_late medical note inside",
      type: "wake_late",
      kind: "medical_note",
      start: 0,
      end: 1 * H,
      outcome: "accepted",
    },
    {
      name: "wake_late ticket the day before",
      type: "wake_late",
      kind: "ticket",
      start: -24 * H,
      end: -23 * H,
      outcome: "kept",
    },
    // routine_missed: proof of time inside the window plus grace
    {
      name: "routine_missed receipt inside",
      type: "routine_missed",
      kind: "proof_of_time",
      start: 10 * MIN,
      outcome: "accepted",
    },
    {
      name: "routine_missed receipt later",
      type: "routine_missed",
      kind: "proof_of_time",
      start: 4 * H,
      outcome: "kept",
    },
    // bedtime_missed
    {
      name: "bedtime_missed schedule inside",
      type: "bedtime_missed",
      kind: "night_schedule",
      start: 0,
      end: 2 * H,
      outcome: "accepted",
    },
    {
      name: "bedtime_missed schedule earlier",
      type: "bedtime_missed",
      kind: "night_schedule",
      start: -10 * H,
      end: -8 * H,
      outcome: "kept",
    },
    {
      name: "bedtime_missed message inside",
      type: "bedtime_missed",
      kind: "message",
      start: 20 * MIN,
      outcome: "accepted",
    },
  ];
  it.each(rows)("$name", (row) => {
    const result = reviewEvidence(
      {
        type: row.type,
        weightSnapshot: DEFAULT_FAULT_SETTINGS.weights[row.type],
        timeSpan: span,
        recordedFacts: { calendarCoversSpan: row.calendarCoversSpan },
        evidence: [
          {
            kind: row.kind,
            startAt: at(row.start),
            endAt: row.end == null ? null : at(row.end),
            contentMatches: row.contentMatches ?? true,
          },
        ],
      },
      DEFAULT_FAULT_SETTINGS,
    );
    expect(result.outcome).toBe(row.outcome);
  });

  // A wake-up is judged on its own local day. The span is 10:00-10:30 on 2026-11-26 in UTC+7.
  type WakeRow = {
    name: string;
    kind: EvidenceKind;
    startAt: string;
    endAt?: string;
    timeZone?: string;
    outcome: "accepted" | "kept";
  };
  const wakeRows: WakeRow[] = [
    {
      name: "early train ticket",
      kind: "ticket",
      startAt: "2026-11-26T01:00:00Z",
      outcome: "accepted",
    },
    {
      name: "ticket after wake time plus grace",
      kind: "ticket",
      startAt: "2026-11-26T03:31:00Z",
      outcome: "kept",
    },
    {
      name: "ticket late the evening before",
      kind: "ticket",
      startAt: "2026-11-25T16:00:00Z",
      outcome: "kept",
    },
    {
      name: "photo of the previous day",
      kind: "original_photo",
      startAt: "2026-11-25T03:00:00Z",
      outcome: "kept",
    },
    {
      name: "photo 1 ms before local midnight",
      kind: "original_photo",
      startAt: "2026-11-25T16:59:59.999Z",
      outcome: "kept",
    },
    {
      name: "photo at local midnight",
      kind: "original_photo",
      startAt: "2026-11-25T17:00:00Z",
      outcome: "accepted",
    },
    {
      name: "date-only medical note of the day",
      kind: "medical_note",
      startAt: "2026-11-26T00:00:00Z",
      outcome: "accepted",
    },
    {
      name: "date-only medical note written as local midnight",
      kind: "medical_note",
      startAt: "2026-11-25T17:00:00Z",
      outcome: "accepted",
    },
    {
      name: "medical note of that afternoon",
      kind: "medical_note",
      startAt: "2026-11-26T08:00:00Z",
      outcome: "accepted",
    },
    {
      name: "date-only medical note of the day before",
      kind: "medical_note",
      startAt: "2026-11-25T00:00:00Z",
      outcome: "kept",
    },
    {
      name: "date-only medical note of the day after",
      kind: "medical_note",
      startAt: "2026-11-27T00:00:00Z",
      outcome: "kept",
    },
    {
      name: "sick leave that covers the day",
      kind: "medical_note",
      startAt: "2026-11-24T00:00:00Z",
      endAt: "2026-11-28T00:00:00Z",
      outcome: "accepted",
    },
    {
      name: "sick leave that ended the day before",
      kind: "medical_note",
      startAt: "2026-11-23T00:00:00Z",
      endAt: "2026-11-25T00:00:00Z",
      outcome: "kept",
    },
    // In New York the span is 22:00-22:30 on 2026-11-25.
    {
      name: "date-only medical note west of UTC",
      kind: "medical_note",
      startAt: "2026-11-25T00:00:00Z",
      timeZone: "America/New_York",
      outcome: "accepted",
    },
    {
      name: "photo of the user's local day west of UTC",
      kind: "original_photo",
      startAt: "2026-11-25T11:00:00Z",
      timeZone: "America/New_York",
      outcome: "accepted",
    },
  ];
  it.each(wakeRows)("wake_late $name is $outcome", (row) => {
    const settings = {
      ...DEFAULT_FAULT_SETTINGS,
      ...(row.timeZone ? { timeZone: row.timeZone } : {}),
    };
    const result = reviewEvidence(
      {
        type: "wake_late",
        weightSnapshot: 2,
        timeSpan: span,
        recordedFacts: {},
        evidence: [
          {
            kind: row.kind,
            startAt: new Date(row.startAt),
            endAt: row.endAt ? new Date(row.endAt) : null,
            contentMatches: true,
          },
        ],
      },
      settings,
    );
    expect(result.outcome).toBe(row.outcome);
  });

  it("keeps the points of the outcome: 0, honest multiplier, or full", () => {
    const base = {
      type: "no_face" as const,
      weightSnapshot: 2,
      timeSpan: span,
      recordedFacts: {},
    };
    const hit = {
      kind: "call_log" as const,
      startAt: at(60_000),
      endAt: null,
      contentMatches: true,
    };
    const miss = { ...hit, startAt: at(9 * H) };
    expect(reviewEvidence({ ...base, evidence: [hit] }, DEFAULT_FAULT_SETTINGS).points).toBe(0);
    expect(reviewEvidence({ ...base, evidence: [miss] }, DEFAULT_FAULT_SETTINGS).points).toBe(2);
    const late = { ...base, type: "late_start" as const, weightSnapshot: 10 };
    const partial = {
      kind: "calendar" as const,
      startAt: at(20 * 60_000),
      endAt: at(2 * H),
      contentMatches: true,
    };
    const r = reviewEvidence({ ...late, evidence: [partial] }, DEFAULT_FAULT_SETTINGS);
    expect(r.outcome).toBe("partly_accepted");
    expect(r.points).toBe(Math.floor((10 * DEFAULT_FAULT_SETTINGS.honestPercent + 50) / 100));
  });

  it("takes the best file of several and keeps the fault when there are none", () => {
    const base = { type: "no_face" as const, weightSnapshot: 2, timeSpan: span, recordedFacts: {} };
    const miss = {
      kind: "call_log" as const,
      startAt: at(9 * H),
      endAt: null,
      contentMatches: true,
    };
    const hit = { ...miss, startAt: at(60_000) };
    expect(reviewEvidence({ ...base, evidence: [miss, hit] }, DEFAULT_FAULT_SETTINGS).outcome).toBe(
      "accepted",
    );
    expect(reviewEvidence({ ...base, evidence: [] }, DEFAULT_FAULT_SETTINGS).outcome).toBe("kept");
  });

  it("is deterministic: the same inputs give the same output", () => {
    const input = {
      type: "no_face" as const,
      weightSnapshot: 2,
      timeSpan: span,
      recordedFacts: {},
      evidence: [
        { kind: "call_log" as const, startAt: at(60_000), endAt: null, contentMatches: true },
      ],
    };
    expect(reviewEvidence(input, DEFAULT_FAULT_SETTINGS)).toEqual(
      reviewEvidence(input, DEFAULT_FAULT_SETTINGS),
    );
  });

  it("accepts a kind for every fault type", () => {
    for (const kinds of Object.values(ACCEPTED_EVIDENCE_KINDS))
      expect(kinds.length).toBeGreaterThan(0);
  });
});

// ---- service ----

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("png body")]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("jpg body")]);
const PDF = Buffer.from("%PDF-1.7 body");
const GIF = Buffer.from("GIF89a body");

const extraction = (over: Partial<ExtractedEvidence> = {}): ExtractedEvidence => ({
  kind: "call_log",
  startAt: at(60_000).toISOString(),
  endAt: null,
  timeText: "03:01",
  timeSource: "content",
  text: "Call log 03:01 missed",
  contentMatches: true,
  ...over,
});

const detected: EventPayload<"fault.detected"> = {
  signalRef: "sig-1",
  type: "no_face",
  occurredAt: T0.toISOString(),
  reason: "none",
  reasonRef: null,
  reasonKind: null,
  overlapsOutage: false,
};
const envelope = {
  id: "44444444-4444-4444-8444-444444444444",
  type: "fault.detected",
  userId: USER,
  occurredAt: T0.toISOString(),
  schemaVersion: 1,
  payload: detected,
} as EventEnvelope;

async function setup(
  opts: {
    extracted?: ExtractedEvidence | null;
    maxFileMb?: number;
    retentionDays?: number;
    key?: Buffer | null;
    reader?: EvidenceReader;
  } = {},
) {
  const faultStore = new InMemoryFaultStore();
  let n = 0;
  const faults = createFaultService({
    store: faultStore,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  });
  await faults.onFaultDetected(envelope, T0);
  const fault = faultStore.list(USER)[0]!;
  const store = new InMemoryEvidenceStore();
  const reader: EvidenceReader =
    opts.reader ?? (async () => (opts.extracted === undefined ? extraction() : opts.extracted));
  const evidence = createEvidenceService({
    faults,
    faultStore,
    store,
    reader,
    sealKey: opts.key === null ? undefined : (opts.key ?? KEY),
    readSettings: async () => ({
      ...DEFAULT_EVIDENCE_SETTINGS,
      ...(opts.maxFileMb ? { maxFileMb: opts.maxFileMb } : {}),
      ...(opts.retentionDays ? { retentionDays: opts.retentionDays } : {}),
    }),
    readFaultSpan: async () => span,
    newId: () => `99999999-9999-4999-8999-${String(++n).padStart(12, "0")}`,
  });
  return { faults, faultStore, store, evidence, fault };
}

const file = (bytes: Buffer, mimeType: string) => ({ name: "proof", mimeType, bytes });

describe("upload refusal leaves the fault unchanged", () => {
  const cases = [
    { name: "a GIF", f: file(GIF, "image/gif"), code: "rules.evidence_bad_format" },
    {
      name: "a text file",
      f: file(Buffer.from("hello"), "text/plain"),
      code: "rules.evidence_bad_format",
    },
    {
      name: "a PNG label on JPG bytes",
      f: file(JPG, "image/png"),
      code: "rules.evidence_bad_format",
    },
    {
      name: "a file over the size limit",
      f: file(Buffer.concat([PNG, Buffer.alloc(1_100_000)]), "image/png"),
      code: "rules.evidence_too_large",
      maxFileMb: 1,
    },
  ];
  it.each(cases)("$name", async ({ f, code, maxFileMb }) => {
    const { evidence, faultStore, store, fault } = await setup({ maxFileMb });
    const r = await evidence.submit(USER, fault.id, { reasonRef: REASON, files: [f] }, at(60_000));
    expect(r).toEqual({ ok: false, error: code });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
    expect(faultStore.list(USER)[0]!.points).toBe(0);
    expect(store.all()).toHaveLength(0);
  });

  it("a file without a readable date and time", async () => {
    const { evidence, faultStore, store, fault } = await setup({
      extracted: extraction({ startAt: null }),
    });
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.evidence_no_datetime" });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
    expect(store.all()).toHaveLength(0);
  });

  it("a date read from the content that is not in the text verbatim", async () => {
    const { evidence, faultStore, fault } = await setup({
      extracted: extraction({ timeText: "05:55", text: "Call log 03:01 missed" }),
    });
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.evidence_no_datetime" });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
  });

  it("a file nothing could be read from", async () => {
    const { evidence, fault } = await setup({ extracted: null });
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PDF, "application/pdf")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.evidence_no_datetime" });
  });

  it("a kind the fault type does not accept", async () => {
    const { evidence, fault } = await setup({ extracted: extraction({ kind: "ticket" }) });
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.evidence_kind_not_accepted" });
  });

  it("one bad file among good ones refuses the whole action", async () => {
    const { evidence, faultStore, fault } = await setup();
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png"), file(GIF, "image/gif")] },
      at(60_000),
    );
    expect(r).toMatchObject({ ok: false, error: "rules.evidence_bad_format" });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
  });

  it("nothing is stored without a sealing key", async () => {
    const { evidence, faultStore, store, fault } = await setup({ key: null });
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.evidence_storage_unavailable" });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
    expect(store.all()).toHaveLength(0);
  });

  it("a final fault accepts nothing", async () => {
    const { evidence, faults, fault } = await setup();
    await faults.runJob(new Date(fault.faultDeadline));
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.fault_final" });
  });
});

describe("an answer with more files than `ai` reads over the daily cap", () => {
  type Read = "good" | "unreadable" | "wrong_kind" | "slow" | "over_cap";
  const READS: Record<Read, () => ExtractedEvidence | null> = {
    good: () => extraction(),
    unreadable: () => null,
    wrong_kind: () => extraction({ kind: "ticket" }),
    slow: () => {
      throw new EvidenceNotReadError("rules.evidence_read_timeout");
    },
    over_cap: () => {
      throw new EvidenceNotReadError("rules.evidence_token_cap");
    },
  };
  const cap = "rules.evidence_token_cap";

  it.each<[string, Read[], string]>([
    ["the files over the limit come last", ["good", "good", "over_cap"], cap],
    ["an unreadable file comes first", ["unreadable", "over_cap"], cap],
    ["a file of another kind comes first", ["wrong_kind", "over_cap"], cap],
    ["a slow file comes first", ["slow", "over_cap"], cap],
    ["the unreadable file comes last", ["over_cap", "unreadable"], cap],
    ["no file is over the cap", ["unreadable", "good"], "rules.evidence_no_datetime"],
  ])("says why when %s", async (_name, reads, code) => {
    const { evidence, faultStore, store, fault } = await setup({
      reader: async (f) => READS[f.name as Read](),
    });
    const files = reads.map((name) => ({ ...file(PNG, "image/png"), name }));
    const r = await evidence.submit(USER, fault.id, { reasonRef: REASON, files }, at(60_000));
    expect(r).toEqual({ ok: false, error: code });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
    expect(store.all()).toHaveLength(0);
  });

  it("tells the reader which fault is answered", async () => {
    const asked: string[] = [];
    const { evidence, fault } = await setup({
      reader: async (_file, context) => {
        asked.push(context.faultId);
        return extraction();
      },
    });
    const files = [file(PNG, "image/png")];
    await evidence.submit(USER, fault.id, { reasonRef: REASON, files }, at(60_000));
    expect(asked).toEqual([fault.id]);
  });
});

describe("a reason with valid evidence", () => {
  it.each([
    ["png", PNG, "image/png"],
    ["jpg", JPG, "image/jpeg"],
    ["pdf", PDF, "application/pdf"],
  ])("moves the fault to under_review with no points (%s)", async (_n, bytes, mime) => {
    const { evidence, faultStore, store, fault } = await setup();
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(bytes, mime)] },
      at(60_000),
    );
    expect(r.ok).toBe(true);
    const f = faultStore.list(USER)[0]!;
    expect(f.status).toBe("under_review");
    expect(f.points).toBe(0);
    expect(store.all()).toHaveLength(1);
  });

  it("without a reason the fault does not move", async () => {
    const { evidence, faultStore, store, fault } = await setup();
    const r = await evidence.submit(
      USER,
      fault.id,
      { reasonRef: null, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(r).toEqual({ ok: false, error: "rules.reason_required" });
    expect(faultStore.list(USER)[0]!.status).toBe("pending_reason");
    expect(store.all()).toHaveLength(0);
  });

  it("stores the file encrypted and never in the clear", async () => {
    const { evidence, store, fault } = await setup();
    await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    const [rec] = store.all();
    expect(rec!.sealed.includes(PNG.subarray(4))).toBe(false);
    expect(evidence.open(rec!)!.equals(PNG)).toBe(true);
    expect(() =>
      evidence.open({ ...rec!, userId: "22222222-2222-4222-8222-222222222222" }),
    ).toThrow();
  });

  it("reviews the stored evidence and finishes the fault", async () => {
    const { evidence, faultStore, fault } = await setup();
    await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    const r = await evidence.review(USER, fault.id, at(2 * 60_000));
    expect(r.ok).toBe(true);
    expect(faultStore.list(USER)[0]).toMatchObject({
      status: "final",
      outcome: "accepted",
      points: 0,
    });
  });

  it("keeps the points when the evidence time does not overlap", async () => {
    const { evidence, faultStore, fault } = await setup({
      extracted: extraction({
        startAt: at(9 * H).toISOString(),
        timeText: "12:00",
        text: "log 12:00",
      }),
    });
    await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    await evidence.review(USER, fault.id, at(2 * 60_000));
    expect(faultStore.list(USER)[0]).toMatchObject({
      status: "final",
      outcome: "kept",
      points: DEFAULT_FAULT_SETTINGS.weights.no_face,
    });
  });
});

describe("retention", () => {
  it("deletes the files evidence.retention_days after the fault is final, not before", async () => {
    const { evidence, store, fault } = await setup({ retentionDays: 5 });
    await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    const finalAt = at(2 * 60_000);
    await evidence.review(USER, fault.id, finalAt);
    const day = 24 * H;
    expect(await evidence.purge(new Date(finalAt.getTime() + 5 * day - 1))).toBe(0);
    expect(store.all()).toHaveLength(1);
    expect(await evidence.purge(new Date(finalAt.getTime() + 5 * day))).toBe(1);
    expect(store.all()).toHaveLength(0);
  });

  it("never deletes the files of a fault that is not final", async () => {
    const { evidence, store, fault } = await setup({ retentionDays: 1 });
    await evidence.submit(
      USER,
      fault.id,
      { reasonRef: REASON, files: [file(PNG, "image/png")] },
      at(60_000),
    );
    expect(await evidence.purge(at(400 * 24 * H))).toBe(0);
    expect(store.all()).toHaveLength(1);
  });
});

describe("locale files", () => {
  const codes = [
    "rules.evidence_bad_format",
    "rules.evidence_too_large",
    "rules.evidence_no_datetime",
    "rules.evidence_kind_not_accepted",
    "rules.evidence_storage_unavailable",
    "rules.evidence_token_cap",
    "rules.evidence_no_key",
    "rules.evidence_reading_failed",
  ];
  it.each(codes)("has a text for %s in vi and en", (code) => {
    expect((en as Record<string, string>)[code]).toBeTruthy();
    expect((vi as Record<string, string>)[code]).toBeTruthy();
  });
});
