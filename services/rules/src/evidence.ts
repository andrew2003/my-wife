import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  SETTINGS,
  type EvidenceCatalogueRow,
  type EvidenceKind,
  type FaultOutcome,
  type FaultType,
} from "@my-wife/contracts";
import {
  DEFAULT_FAULT_SETTINGS,
  scoreFault,
  type FaultActionResult,
  type FaultService,
  type FaultSettings,
  type FaultStore,
} from "./fault";
import type { Awaitable } from "./keyed-queue";

const DAY_MS = 24 * 3_600_000;
const MB = 1024 * 1024;

/** The web proxy drops a request with no answer after this long (Next `proxyTimeout`). */
export const WEB_PROXY_TIMEOUT_MS = 30_000;
/**
 * Default time for one answer to have its files read, counted from the start of the request. It is
 * above the time `ai` waits for the provider; the rest of the proxy's time is for storing and
 * replying.
 */
export const EVIDENCE_READ_BUDGET_MS = 26_000;
/**
 * Default number of files one answer may carry. All are read at once, so none waits for another
 * and the number does not change the time an answer takes; each one is held in memory.
 */
export const EVIDENCE_MAX_FILES = 4;

/** Evidence settings of one user (admin scope); defaults come from the registry. */
export type EvidenceSettings = {
  /** `evidence.max_file_mb` */
  maxFileMb: number;
  /** `evidence.retention_days`: files are deleted this long after the fault is final. */
  retentionDays: number;
};

export const DEFAULT_EVIDENCE_SETTINGS: EvidenceSettings = {
  maxFileMb: SETTINGS["evidence.max_file_mb"].default,
  retentionDays: SETTINGS["evidence.retention_days"].default,
};

export type { EvidenceKind };

const CAMERA_KINDS: readonly EvidenceKind[] = ["device_error", "outage_notice"];

/** The kinds each fault type accepts (docs/spec/12-rules.md, "Evidence"). */
export const ACCEPTED_EVIDENCE_KINDS: Record<FaultType, readonly EvidenceKind[]> = {
  late_start: ["calendar", "message", "workplace_letter"],
  no_face: ["call_log", "message", "document"],
  camera_off: CAMERA_KINDS,
  heartbeat_lost: CAMERA_KINDS,
  tab_away: ["work_app"],
  wake_late: ["original_photo", "medical_note", "ticket"],
  routine_missed: ["proof_of_time", "message", "ticket", "medical_note", "document"],
  bedtime_missed: ["night_schedule", "message"],
};

/** Catalogue row order: the six fault types of the canvas, then the abandoned committed habit. */
const CATALOGUE_ORDER: readonly { key: EvidenceCatalogueRow["key"]; faultType: FaultType }[] = [
  { key: "late_start", faultType: "late_start" },
  { key: "no_face", faultType: "no_face" },
  { key: "camera_off", faultType: "camera_off" },
  { key: "tab_away", faultType: "tab_away" },
  { key: "wake_late", faultType: "wake_late" },
  { key: "bedtime_missed", faultType: "bedtime_missed" },
  { key: "abandoned_habit", faultType: "routine_missed" },
];

/** Pure: the evidence catalogue shown on the faults tab (`GET /faults/evidence-catalogue`). */
export function buildEvidenceCatalogue(): EvidenceCatalogueRow[] {
  return CATALOGUE_ORDER.map(({ key, faultType }) => ({
    key,
    faultType,
    kinds: [...ACCEPTED_EVIDENCE_KINDS[faultType]],
    ruleKey: `rules.evidence_rule.${key}`,
  }));
}

// ---- reviewEvidence (pure) ----

/** The setting that says how long each monitor signal lasted before its fault opened. */
const SIGNAL_SECONDS: Partial<Record<FaultType, number>> = {
  late_start: SETTINGS["monitor.late_start_grace_minutes"].default * 60,
  no_face: SETTINGS["monitor.no_face_seconds"].default,
  camera_off: SETTINGS["monitor.heartbeat_missing_seconds"].default,
  heartbeat_lost: SETTINGS["monitor.heartbeat_missing_seconds"].default,
  tab_away: SETTINGS["monitor.tab_away_seconds"].default,
};

const MINUTE_MS = 60_000;

/**
 * Pure: the period evidence is compared with. A routine fault carries its own period. A monitor
 * fault lasts from the start of its signal to its end, and never less than the signal had to last
 * for the fault to open. While the signal goes on the period reaches `now`; with no knowledge of
 * the end (an older event) it is that minimum. `coverTo` is what excusing evidence for a late
 * start has to cover: the minimum, so a longer signal never asks for more.
 */
export function faultSpan(
  fault: {
    type: FaultType;
    occurredAt: string;
    evidenceSpan?: { from: string; to: string };
    signalEnd?: string | null;
  },
  settings: FaultSettings,
  now: Date,
): { from: Date; to: Date; coverTo?: Date } {
  if (fault.evidenceSpan) {
    return { from: new Date(fault.evidenceSpan.from), to: new Date(fault.evidenceSpan.to) };
  }
  const from = new Date(fault.occurredAt);
  const seconds = settings.signalSeconds?.[fault.type] ?? SIGNAL_SECONDS[fault.type] ?? 0;
  const least = new Date(from.getTime() + seconds * 1000);
  if (fault.signalEnd === undefined) return { from, to: least };
  const end = fault.signalEnd === null ? now : new Date(fault.signalEnd);
  return { from, to: end > least ? end : least, coverTo: least };
}

export type EvidenceFact = {
  kind: EvidenceKind;
  /** The date and time read from the file (or the start of the period it shows). */
  startAt: Date;
  endAt: Date | null;
  /** Whether the content matches the recorded facts (for `tab_away`: the work of the block). */
  contentMatches: boolean;
};

export type ReviewEvidenceInput = {
  type: FaultType;
  weightSnapshot: number;
  timeSpan: { from: Date; to: Date; coverTo?: Date };
  recordedFacts: {
    /** What the connected calendar says about the late period; absent when none is connected. */
    calendarCoversSpan?: boolean;
  };
  evidence: readonly EvidenceFact[];
};

export type ReviewResult = {
  outcome: Exclude<FaultOutcome, "waived_system">;
  points: number;
};

type Verdict = "full" | "partial" | "none";

/** The calendar day of an instant in `timeZone`, `YYYY-MM-DD`. */
function localDay(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

/** A date with no time is read as UTC midnight and means the date as written, in any zone. */
const writtenDay = (at: number, timeZone: string): string =>
  at % DAY_MS === 0 ? new Date(at).toISOString().slice(0, 10) : localDay(at, timeZone);

/**
 * A wake-up is judged on its own local day. A photo or a ticket counts from the start of that day
 * to wake time plus grace (an early train); a medical note counts when its dates cover the day.
 */
function coversWakeUp(
  e: EvidenceFact,
  span: ReviewEvidenceInput["timeSpan"],
  timeZone: string,
): boolean {
  const start = e.startAt.getTime();
  const end = (e.endAt ?? e.startAt).getTime();
  const day = localDay(span.from.getTime(), timeZone);
  if (e.kind === "medical_note") {
    return writtenDay(start, timeZone) <= day && day <= writtenDay(end, timeZone);
  }
  const last = e.kind === "original_photo" ? start : end;
  return start <= span.to.getTime() && localDay(last, timeZone) >= day;
}

function judge(input: ReviewEvidenceInput, e: EvidenceFact, timeZone: string): Verdict {
  if (!ACCEPTED_EVIDENCE_KINDS[input.type].includes(e.kind)) return "none";
  if (input.type === "wake_late") {
    return coversWakeUp(e, input.timeSpan, timeZone) ? "full" : "none";
  }
  // Screenshots and logs show minutes, so a monitor fault is compared by the minute.
  const step = input.type in SIGNAL_SECONDS ? MINUTE_MS : 1;
  const whole = (at: Date) => Math.floor(at.getTime() / step);
  const start = whole(e.startAt);
  const end = whole(e.endAt ?? e.startAt);
  const from = whole(input.timeSpan.from);
  const to = whole(input.timeSpan.to);
  const overlaps = start <= to && end >= from;
  if (!overlaps) return "none";
  if (input.type === "tab_away") return e.contentMatches ? "full" : "none";
  if (input.type === "late_start") {
    const covers = start <= from && end >= whole(input.timeSpan.coverTo ?? input.timeSpan.to);
    if (!covers) return "partial";
    return input.recordedFacts.calendarCoversSpan === false ? "partial" : "full";
  }
  return "full";
}

/**
 * Pure: the outcome of a review. The best file decides: `accepted` cancels the points,
 * `partly_accepted` reduces them by the honest multiplier, `kept` leaves them as they were.
 */
export function reviewEvidence(input: ReviewEvidenceInput, settings: FaultSettings): ReviewResult {
  const timeZone = settings.timeZone ?? SETTINGS["calendar.time_zone"].default;
  const verdicts = input.evidence.map((e) => judge(input, e, timeZone));
  const outcome = verdicts.includes("full")
    ? "accepted"
    : verdicts.includes("partial")
      ? "partly_accepted"
      : "kept";
  if (outcome === "accepted") return { outcome, points: 0 };
  const { points } = scoreFault(
    {
      type: input.type,
      reason: outcome === "partly_accepted" ? "honest" : "none",
      weight: input.weightSnapshot,
    },
    settings,
  );
  return { outcome, points };
}

// ---- upload validation ----

export type EvidenceFileInput = { name: string; mimeType: string; bytes: Buffer };

/** What reading a file proposed. A proposal, never an outcome. */
export type ExtractedEvidence = {
  kind: EvidenceKind;
  /** ISO date and time of the file (or the start of the period it shows). */
  startAt: string | null;
  endAt: string | null;
  /** The date and time exactly as written in the content. */
  timeText: string | null;
  /** `metadata` (capture time stored in the file) or `content` (read from the text or image). */
  timeSource: "metadata" | "content";
  /** Text read from the file; a time read from the content must appear in it verbatim. */
  text: string;
  contentMatches: boolean;
};

/** Whose file it is and what it should prove; the reader needs both to read it. */
export type EvidenceContext = {
  userId: string;
  /** The fault being answered; `ai` charges reads over the daily token cap to it. */
  faultId: string;
  faultType: FaultType;
  /** Aborted when the time for reading is over; the answer of the read is then not used. */
  signal?: AbortSignal;
};

export type EvidenceReader = (
  file: EvidenceFileInput,
  context: EvidenceContext,
) => Promise<ExtractedEvidence | null>;

/** Thrown by a reader that may not send the file: the `evidence` consent is missing or outdated. */
export class EvidenceNotPermittedError extends Error {
  constructor() {
    super("evidence reading not permitted");
    this.name = "EvidenceNotPermittedError";
  }
}

/**
 * Thrown by a reader when a file was not read for a reason unrelated to the file. Returning null
 * instead says that the file itself could not be read.
 */
export class EvidenceNotReadError extends Error {
  constructor(
    readonly code:
      | "rules.evidence_too_large"
      | "rules.evidence_token_cap"
      | "rules.evidence_no_key"
      | "rules.evidence_reading_failed"
      | "rules.evidence_read_timeout",
  ) {
    super(code);
    this.name = "EvidenceNotReadError";
  }
}

export type EvidenceError =
  | "rules.evidence_bad_format"
  | "rules.evidence_too_large"
  | "rules.evidence_no_datetime"
  | "rules.evidence_consent_required"
  | "rules.evidence_token_cap"
  | "rules.evidence_no_key"
  | "rules.evidence_reading_failed"
  | "rules.evidence_kind_not_accepted"
  | "rules.evidence_missing"
  | "rules.evidence_storage_unavailable"
  | "rules.evidence_read_timeout"
  | "rules.evidence_too_many_files";

const MAGIC: readonly { mime: string; prefix: readonly number[] }[] = [
  { mime: "image/jpeg", prefix: [0xff, 0xd8, 0xff] },
  { mime: "image/png", prefix: [0x89, 0x50, 0x4e, 0x47] },
  { mime: "application/pdf", prefix: [0x25, 0x50, 0x44, 0x46] },
];

/** Pure: true when the bytes are a JPG, PNG or PDF and agree with the declared type. */
export function isAllowedFormat(file: EvidenceFileInput): boolean {
  return MAGIC.some(
    (m) => m.mime === file.mimeType && m.prefix.every((b, i) => file.bytes[i] === b),
  );
}

/** Pure: the time proposed by the reader, accepted only when it is verifiable. */
export function acceptedTime(
  x: ExtractedEvidence | null,
): { start: Date; end: Date | null } | null {
  if (!x || !x.startAt) return null;
  const start = new Date(x.startAt);
  if (Number.isNaN(start.getTime())) return null;
  if (x.timeSource === "content") {
    // A time read from the content counts only when it appears verbatim in the text.
    if (!x.timeText || !x.text.includes(x.timeText)) return null;
  }
  let end: Date | null = null;
  if (x.endAt) {
    end = new Date(x.endAt);
    if (Number.isNaN(end.getTime()) || end.getTime() < start.getTime()) return null;
  }
  return { start, end };
}

// ---- reading within the time limit ----

/** A signal aborted `ms` from now; `stop` releases the timer once reading is done. */
function startDeadline(ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, stop: () => clearTimeout(timer) };
}

/** `work`, or null as soon as `signal` aborts, also when the work ignores the signal. */
function unlessAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    work()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// ---- sealing ----

/** AES-256-GCM; the user and the evidence id are authenticated data. */
export function sealBytes(key: Buffer, plain: Buffer, aad: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  // Written into place piece by piece, so the file is not copied a second time.
  const sealed = Buffer.allocUnsafe(28 + plain.length);
  nonce.copy(sealed, 0);
  for (let at = 0; at < plain.length; at += MB) {
    cipher.update(plain.subarray(at, at + MB)).copy(sealed, 28 + at);
  }
  cipher.final();
  cipher.getAuthTag().copy(sealed, 12);
  return sealed;
}

export function openBytes(key: Buffer, sealed: Buffer, aad: string): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}

// ---- store ----

export type EvidenceRecord = {
  id: string;
  userId: string;
  faultId: string;
  kind: EvidenceKind;
  startAt: string;
  endAt: string | null;
  contentMatches: boolean;
  mimeType: string;
  uploadedAt: string;
  /** nonce + tag + ciphertext; the clear file is never kept. */
  sealed: Buffer;
};

export interface EvidenceStore {
  put(record: EvidenceRecord): Awaitable<void>;
  listByFault(userId: string, faultId: string): Awaitable<readonly EvidenceRecord[]>;
  /** The same without the file bytes, which a review does not need and which are large. */
  factsByFault(
    userId: string,
    faultId: string,
  ): Awaitable<readonly Omit<EvidenceRecord, "sealed">[]>;
  /** Every stored file of every user, for the purge job; the bytes are not needed. */
  all(): Awaitable<readonly Pick<EvidenceRecord, "id" | "userId" | "faultId">[]>;
  delete(userId: string, id: string): Awaitable<void>;
}

export class InMemoryEvidenceStore implements EvidenceStore {
  private readonly records = new Map<string, EvidenceRecord>();
  put(record: EvidenceRecord) {
    this.records.set(record.id, record);
  }
  listByFault(userId: string, faultId: string) {
    return [...this.records.values()].filter((r) => r.userId === userId && r.faultId === faultId);
  }
  factsByFault(userId: string, faultId: string) {
    return this.listByFault(userId, faultId).map(({ sealed: _sealed, ...facts }) => facts);
  }
  all() {
    return [...this.records.values()];
  }
  delete(_userId: string, id: string) {
    this.records.delete(id);
  }
}

// ---- service ----

export type EvidenceServiceDeps = {
  faults: FaultService;
  faultStore: FaultStore;
  store: EvidenceStore;
  /** Reads a file (the user's model under consent `evidence`); absent means nothing is readable. */
  reader?: EvidenceReader;
  /** 32-byte key; without it nothing is stored (never in the clear). */
  sealKey?: Buffer;
  readSettings?: (userId: string) => Promise<EvidenceSettings>;
  /** Time to read the files of one answer; `EVIDENCE_READ_BUDGET_MS` when absent. */
  readBudgetMs?: number;
  /** Files one answer may carry; `EVIDENCE_MAX_FILES` when absent. */
  maxFiles?: number;
  /** Fault scoring settings in force when the fault happened; registry defaults when absent. */
  readFaultSettings?: (userId: string, at: Date) => Promise<FaultSettings>;
  /** The time span of the fault; defaults to `faultSpan`. */
  readFaultSpan?: (
    userId: string,
    fault: { id: string; type: FaultType; occurredAt: string },
  ) => Promise<{ from: Date; to: Date }>;
  readRecordedFacts?: (
    userId: string,
    faultId: string,
  ) => Promise<ReviewEvidenceInput["recordedFacts"]>;
  /** Whether the bus still holds an event published up to then; absent without a bus in between. */
  eventsConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  /** A fault under review that could not be reviewed in this run; the next run tries again. */
  onReviewError?: (faultId: string, err: unknown) => void;
  newId?: () => string;
};

export type SubmitInput = {
  /** The reason on the card; null keeps the reason already on the fault. */
  reasonRef: string | null;
  files: readonly EvidenceFileInput[];
  /** The typed answer: the reason text and the kind the user chose (null for none). */
  typed?: { reasonText: string; evidenceKind: EvidenceKind | null };
  /** Time already spent on the request; it counts in the time for reading the files. */
  elapsedMs?: number;
};

/** What checking one read file gave: the facts to store, or why it is refused. */
type Checked =
  | {
      ok: true;
      facts: Pick<EvidenceRecord, "kind" | "startAt" | "endAt" | "contentMatches" | "mimeType">;
    }
  | { ok: false; error: EvidenceError };

export type SubmitResult = FaultActionResult | { ok: false; error: EvidenceError };

export function createEvidenceService(deps: EvidenceServiceDeps) {
  const newId = deps.newId ?? randomUUID;
  const readSettings = deps.readSettings ?? (async () => DEFAULT_EVIDENCE_SETTINGS);
  const aad = (userId: string, id: string) => `${userId}:${id}`;
  const findFault = async (userId: string, faultId: string) =>
    (await deps.faultStore.list(userId)).find((f) => f.id === faultId);

  async function finalAt(userId: string, faultId: string): Promise<number | null> {
    const a = (await deps.faultStore.audit(userId)).find(
      (r) =>
        r.faultId === faultId && (r.action === "fault.final" || r.action === "fault.waived_system"),
    );
    return a ? Date.parse(a.at) : null;
  }

  /** Reads one file; a file not read in time is refused like one that cannot be read. */
  async function readFile(
    f: EvidenceFileInput,
    context: EvidenceContext & { signal: AbortSignal },
    chosen: EvidenceKind | null,
  ): Promise<Checked> {
    const reader = deps.reader;
    let read: ExtractedEvidence | null;
    try {
      read = reader ? await unlessAborted(() => reader(f, context), context.signal) : null;
    } catch (error) {
      if (error instanceof EvidenceNotReadError) return { ok: false, error: error.code };
      if (!(error instanceof EvidenceNotPermittedError)) throw error;
      return { ok: false, error: "rules.evidence_consent_required" };
    }
    const time = acceptedTime(read);
    // Out of time says nothing about the file: the user is told to try again.
    if (!read && context.signal.aborted) return { ok: false, error: "rules.evidence_read_timeout" };
    if (!read || !time) return { ok: false, error: "rules.evidence_no_datetime" };
    if (
      !ACCEPTED_EVIDENCE_KINDS[context.faultType].includes(read.kind) ||
      (chosen !== null && read.kind !== chosen)
    ) {
      return { ok: false, error: "rules.evidence_kind_not_accepted" };
    }
    return {
      ok: true,
      facts: {
        kind: read.kind,
        startAt: time.start.toISOString(),
        endAt: time.end ? time.end.toISOString() : null,
        contentMatches: read.contentMatches,
        mimeType: f.mimeType,
      },
    };
  }

  /**
   * The result of `reviewEvidence` on the stored files of a fault under review. With no stored
   * file nothing is decided: an answer is under review only when it came with files, so their
   * absence is a storage fault and must not count against the user.
   */
  async function assess(userId: string, faultId: string, now: Date) {
    const fault = await findFault(userId, faultId);
    if (!fault) return { ok: false, error: "rules.fault_not_found" } as const;
    if (fault.status !== "under_review")
      return { ok: false, error: "rules.fault_not_under_review" } as const;
    const files = await deps.store.factsByFault(userId, faultId);
    if (files.length === 0) return { ok: false, error: "rules.evidence_missing" } as const;
    const occurredAt = new Date(fault.occurredAt);
    const faultSettings =
      fault.settings ??
      (deps.readFaultSettings
        ? await deps.readFaultSettings(userId, occurredAt)
        : DEFAULT_FAULT_SETTINGS);
    const span = deps.readFaultSpan
      ? await deps.readFaultSpan(userId, fault)
      : faultSpan(fault, faultSettings, now);
    const recordedFacts = deps.readRecordedFacts
      ? await deps.readRecordedFacts(userId, faultId)
      : {};
    const result = reviewEvidence(
      {
        type: fault.type,
        weightSnapshot: fault.weightSnapshot,
        timeSpan: span,
        recordedFacts,
        evidence: files.map((r) => ({
          kind: r.kind,
          startAt: new Date(r.startAt),
          endAt: r.endAt ? new Date(r.endAt) : null,
          contentMatches: r.contentMatches,
        })),
      },
      faultSettings,
    );
    return { ok: true, fault, outcome: result.outcome } as const;
  }

  return {
    /**
     * The reason and the evidence of one action. Every file is checked first; one refused file
     * refuses the action and the fault does not change state. The files are read all at once within
     * one time limit, so the answer comes while the caller still waits for it. Valid files are
     * sealed and stored only when the fault accepted the answer.
     */
    async submit(
      userId: string,
      faultId: string,
      input: SubmitInput,
      now: Date,
    ): Promise<SubmitResult> {
      const fault = await findFault(userId, faultId);
      if (!fault) return { ok: false, error: "rules.fault_not_found" } as SubmitResult;
      // Past the deadline the answer is refused anyway, so no file is read or sent.
      if (fault.status === "final" || now.getTime() >= Date.parse(fault.faultDeadline)) {
        return { ok: false, error: "rules.fault_final" };
      }
      const chosen = input.typed?.evidenceKind ?? null;
      if (chosen !== null) {
        if (!ACCEPTED_EVIDENCE_KINDS[fault.type].includes(chosen)) {
          return { ok: false, error: "rules.evidence_kind_not_accepted" };
        }
        if (input.files.length === 0) return { ok: false, error: "rules.evidence_missing" };
      }
      if (input.files.length > (deps.maxFiles ?? EVIDENCE_MAX_FILES)) {
        return { ok: false, error: "rules.evidence_too_many_files" };
      }
      // Started here, so that everything the request does before the files are read counts.
      const budgetMs = deps.readBudgetMs ?? EVIDENCE_READ_BUDGET_MS;
      const deadline = startDeadline(Math.max(0, budgetMs - (input.elapsedMs ?? 0)));
      let checked: Checked[];
      try {
        const settings = await readSettings(userId);
        // Every file is checked before the first one is sent to be read.
        for (const f of input.files) {
          if (!isAllowedFormat(f)) return { ok: false, error: "rules.evidence_bad_format" };
          if (f.bytes.length > settings.maxFileMb * MB) {
            return { ok: false, error: "rules.evidence_too_large" };
          }
        }
        // A file that could not be stored is not sent anywhere.
        if (input.files.length > 0 && !deps.sealKey) {
          return { ok: false, error: "rules.evidence_storage_unavailable" };
        }
        const context = { userId, faultId, faultType: fault.type, signal: deadline.signal };
        checked = await Promise.all(input.files.map((f) => readFile(f, context, chosen)));
      } finally {
        deadline.stop();
      }
      // Over the daily token cap only some files are read; the cap is then the reason to tell,
      // whatever the files that were read gave.
      if (checked.some((c) => !c.ok && c.error === "rules.evidence_token_cap")) {
        return { ok: false, error: "rules.evidence_token_cap" };
      }
      const prepared: { clear: Buffer; facts: Extract<Checked, { ok: true }>["facts"] }[] = [];
      for (const [i, result] of checked.entries()) {
        if (!result.ok) return { ok: false, error: result.error };
        prepared.push({ clear: input.files[i]!.bytes, facts: result.facts });
      }
      // Stored first: a crash must not leave a fault under review without its files. One file at a
      // time, so only one sealed copy is held.
      const stored: string[] = [];
      globalThis.gc?.();
      for (const { clear, facts } of prepared) {
        const id = newId();
        await deps.store.put({
          id,
          ...facts,
          userId,
          faultId,
          uploadedAt: now.toISOString(),
          sealed: sealBytes(deps.sealKey!, clear, aad(userId, id)),
        });
        stored.push(id);
        // The sealed copy is large and the runtime frees it late.
        globalThis.gc?.();
      }
      const answered = await deps.faults.answer(
        userId,
        faultId,
        {
          reasonRef: input.reasonRef,
          evidenceCount: stored.length,
          ...(input.typed
            ? { reasonText: input.typed.reasonText, evidenceKind: input.typed.evidenceKind }
            : {}),
        },
        now,
      );
      if (!answered.ok) for (const id of stored) await deps.store.delete(userId, id);
      return answered;
    },

    /** Opens a stored file; throws when the record is not bound to its user. */
    open(record: EvidenceRecord): Buffer | null {
      if (!deps.sealKey) return null;
      return openBytes(deps.sealKey, record.sealed, aad(record.userId, record.id));
    },

    /** Reviews a fault under review and finishes it with the result. */
    async review(userId: string, faultId: string, now: Date): Promise<SubmitResult> {
      const a = await assess(userId, faultId, now);
      return a.ok ? deps.faults.finishReview(userId, faultId, a.outcome, now) : a;
    },

    /**
     * Reviews every fault that is under review. An accepted one is finished at once; any other
     * stays open for more evidence and is finished at its deadline. The status is the queue: a
     * review that fails is tried again on the next run, also after a restart. An incident still
     * on the bus may waive the fault, so nothing is decided until the events stored up to `now`
     * are read. Returns the number of faults finished.
     */
    async reviewPending(now: Date): Promise<number> {
      let reviewed = 0;
      let drained: boolean | undefined;
      for (const userId of await deps.faultStore.listUserIds()) {
        for (const f of await deps.faultStore.list(userId)) {
          if (f.status !== "under_review") continue;
          try {
            drained ??= deps.eventsConsumedUpTo ? await deps.eventsConsumedUpTo(now) : true;
            if (!drained) return reviewed;
            const a = await assess(userId, f.id, now);
            if (!a.ok) {
              deps.onReviewError?.(f.id, new Error(a.error));
              continue;
            }
            if (a.outcome !== "accepted" && now.getTime() < Date.parse(a.fault.faultDeadline)) {
              continue;
            }
            const done = await deps.faults.finishReview(userId, f.id, a.outcome, now);
            if (done.ok) reviewed++;
            else deps.onReviewError?.(f.id, new Error(done.error));
          } catch (err) {
            deps.onReviewError?.(f.id, err);
          }
        }
      }
      return reviewed;
    },

    /** Deletes files `evidence.retention_days` after their fault is final. Returns the count. */
    async purge(now: Date): Promise<number> {
      let deleted = 0;
      for (const r of await deps.store.all()) {
        const at = await finalAt(r.userId, r.faultId);
        if (at === null) continue;
        const { retentionDays } = await readSettings(r.userId);
        if (now.getTime() >= at + retentionDays * DAY_MS) {
          await deps.store.delete(r.userId, r.id);
          deleted++;
        }
      }
      return deleted;
    },
  };
}

export type EvidenceService = ReturnType<typeof createEvidenceService>;
