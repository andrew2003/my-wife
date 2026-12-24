import { randomUUID } from "node:crypto";
import {
  EVENT_SCHEMA_VERSION,
  SETTINGS,
  type EventEnvelope,
  type EventPayload,
  type EvidenceKind,
  type FaultEntry,
  type FaultOutcome,
  type FaultType,
} from "@my-wife/contracts";
import { createKeyedQueue, type Awaitable } from "./keyed-queue";
import { computeFaultDeadline, defaultWeekClose, outcomeCounts } from "./fault-lifecycle";
import { routineSignal, type EvidenceSpan } from "./routine-fault";

const WEEK_MS = 7 * 24 * 3_600_000;

/**
 * How long after a fault's deadline a reason sent just before it may take to reach the bus: a
 * technical delivery margin, not a user rule.
 */
export const REASON_ARRIVAL_GRACE_MS = 60_000;

/** Fault scoring settings of one user. Values come from the settings API; defaults from the registry. */
export type FaultSettings = {
  /** The user's wake-up grace; the registry default when absent. */
  wakeGraceMinutes?: number;
  /** `calendar.time_zone`: the local day a wake-up fault and its evidence belong to. */
  timeZone?: string;
  weights: Record<FaultType, number>;
  honestPercent: number;
  silentPercent: number;
  quotaPerWeek: number;
  /** `fault.min_answer_hours`: a fault near the week close keeps this long to be answered. */
  minAnswerHours: number;
  /** `monitor.urgent_silent_fault_after_seconds`: a silent `pending_reason` fault is then recorded. */
  urgentSilentAfterSeconds: number;
  /** `admin.incident_waiver_default`: waive faults inside admin incidents. Absent means default. */
  incidentWaiver?: boolean;
  /**
   * How long a monitor signal had lasted when its fault opened, where the user changed it from
   * the registry default: the evidence of the fault is compared with that period.
   */
  signalSeconds?: Partial<Record<FaultType, number>>;
};

/** An admin incident as the rules service knows it (from `incident.*` events). */
export type IncidentWindow = {
  id: string;
  state: "declared" | "active" | "ended" | "cancelled";
  startsAt: string;
  endsAt: string | null;
  scope: "all" | readonly string[];
};

/**
 * Pure: the first non-cancelled incident whose window (inclusive) holds `occurredAt` and
 * whose scope includes the user. An open-ended incident covers every later time.
 */
export function findCoveringIncident(
  occurredAt: string,
  userId: string,
  incidents: readonly IncidentWindow[],
): IncidentWindow | undefined {
  const t = Date.parse(occurredAt);
  return incidents.find(
    (i) =>
      i.state !== "cancelled" &&
      t >= Date.parse(i.startsAt) &&
      (i.endsAt === null || t <= Date.parse(i.endsAt)) &&
      (i.scope === "all" || i.scope.includes(userId)),
  );
}

/** A sick, travel or holiday period as `special_mode.started` announces it. */
export type SpecialPeriod = { id: string; from: string; to: string };

/** Pure: the first period whose window holds `occurredAt`; `from` is inclusive, `to` exclusive. */
export function findCoveringSpecialPeriod(
  occurredAt: string,
  periods: readonly SpecialPeriod[],
): SpecialPeriod | undefined {
  const t = Date.parse(occurredAt);
  return periods.find((p) => t >= Date.parse(p.from) && t < Date.parse(p.to));
}

/** Pure: the periods that share any time with the window [from, to). */
export function overlappingSpecialPeriods(
  from: Date,
  to: Date,
  periods: readonly SpecialPeriod[],
): SpecialPeriod[] {
  return periods.filter(
    (p) => Date.parse(p.from) < to.getTime() && Date.parse(p.to) > from.getTime(),
  );
}

export type WaivedFaultReport = {
  items: { faultId: string; type: FaultType; occurredAt: string; points: number; cause: string }[];
  totalPointsWaived: number;
};

/** Pure: system-waived faults with occurredAt in [from, to), for the weekly report. */
export function summarizeWaivedFaults(
  faults: readonly FaultEntry[],
  from: Date,
  to: Date,
): WaivedFaultReport {
  const items = faults
    .filter((f) => {
      const t = Date.parse(f.occurredAt);
      return f.outcome === "waived_system" && t >= from.getTime() && t < to.getTime();
    })
    .map((f) => ({
      faultId: f.id,
      type: f.type,
      occurredAt: f.occurredAt,
      points: f.points,
      cause: f.waiver ?? "heartbeat_gap_outage",
    }));
  return { items, totalPointsWaived: items.reduce((a, i) => a + i.points, 0) };
}

export const DEFAULT_FAULT_SETTINGS: FaultSettings = {
  timeZone: SETTINGS["calendar.time_zone"].default,
  weights: {
    heartbeat_lost: SETTINGS["fault.weight.camera_off"].default,
    camera_off: SETTINGS["fault.weight.camera_off"].default,
    no_face: SETTINGS["fault.weight.no_face"].default,
    tab_away: SETTINGS["fault.weight.tab_away"].default,
    wake_late: SETTINGS["fault.weight.wake_late"].default,
    bedtime_missed: SETTINGS["fault.weight.bedtime_missed"].default,
    late_start: SETTINGS["fault.weight.late_start"].default,
    routine_missed: SETTINGS["fault.weight.routine_missed"].default,
  },
  honestPercent: SETTINGS["fault.reason_multiplier_percent.honest"].default,
  silentPercent: SETTINGS["fault.reason_multiplier_percent.silent"].default,
  quotaPerWeek: SETTINGS["reason.quota_per_week"].default,
  minAnswerHours: SETTINGS["fault.min_answer_hours"].default,
  urgentSilentAfterSeconds: SETTINGS["monitor.urgent_silent_fault_after_seconds"].default,
  incidentWaiver: SETTINGS["admin.incident_waiver_default"].default,
};

/**
 * Pure: when the silence limit of a fault runs out, in epoch milliseconds. Null while the question
 * is not delivered: the limit never starts.
 */
export function silentAt(
  f: Pick<FaultLedgerEntry, "askedAt" | "occurredAt">,
  silentAfterSeconds: number,
): number | null {
  if (f.askedAt === null) return null;
  return Date.parse(f.askedAt ?? f.occurredAt) + silentAfterSeconds * 1000;
}

/**
 * Pure: whether a fault left unanswered at its deadline is silent. It is when the question was
 * delivered at least the silence limit before the deadline. A limit set above the registry default
 * counts as the default here, so that the setting cannot exempt a delivered question.
 */
export function silentAtDeadline(
  f: Pick<FaultLedgerEntry, "askedAt" | "occurredAt" | "faultDeadline">,
  silentAfterSeconds: number,
): boolean {
  const seconds = Math.min(
    silentAfterSeconds,
    SETTINGS["monitor.urgent_silent_fault_after_seconds"].default,
  );
  const limit = silentAt(f, seconds);
  return limit !== null && limit <= Date.parse(f.faultDeadline);
}

export type FaultReasonKind = "none" | "honest" | "quota_exceeded";

/**
 * Pure: points = weight * multiplier percent, in integer arithmetic, rounded half up.
 * `none` and `quota_exceeded` both score as silent.
 */
export function scoreFault(
  input: {
    type: FaultType;
    reason: FaultReasonKind;
    /** Per-routine weight (`routine.commit.<routine>`); wins over the global weight when valid. */
    weight?: number;
  },
  settings: FaultSettings,
): { weightSnapshot: number; points: number } {
  const defaults = DEFAULT_FAULT_SETTINGS;
  const valid = (n: number) => Number.isInteger(n) && n >= 0;
  const weight =
    input.weight !== undefined && valid(input.weight)
      ? input.weight
      : valid(settings.weights[input.type])
        ? settings.weights[input.type]
        : defaults.weights[input.type];
  const honest = valid(settings.honestPercent) ? settings.honestPercent : defaults.honestPercent;
  const silent = valid(settings.silentPercent) ? settings.silentPercent : defaults.silentPercent;
  const percent = input.reason === "honest" ? honest : silent;
  return { weightSnapshot: weight, points: Math.floor((weight * percent + 50) / 100) };
}

/** The block facts of a signal; the span is computed here, never taken from the sender. */
export function blockFacts(b: {
  title: string;
  expectedAt: string;
  actualAt: string | null;
}): NonNullable<FaultEntry["block"]> {
  const spanMs =
    b.actualAt === null ? null : Math.abs(Date.parse(b.actualAt) - Date.parse(b.expectedAt));
  return {
    title: b.title,
    expectedAt: b.expectedAt,
    actualAt: b.actualAt,
    spanSeconds: spanMs === null ? null : Math.floor(spanMs / 1000),
  };
}

/** Sort and cursor key of a fault: occurrence time, then id as the tie-breaker. */
export function faultPageKey(e: Pick<FaultEntry, "occurredAt" | "id">): string {
  return `${e.occurredAt}|${e.id}`;
}

export type FaultLedgerEntry = FaultEntry & {
  honestReason: boolean;
  /** The user's fault settings in force at detection; every later scoring of the fault uses them. */
  settings?: FaultSettings;
  /**
   * When the question reached the user; the silence limit counts from here. Null while it has not
   * been delivered (the urgent message of a monitor fault, the question about a routine fault):
   * such a fault is never silent. Absent on an entry stored before this was kept.
   */
  askedAt?: string | null;
  /** The period evidence is compared with, when it is more than the instant of the fault. */
  evidenceSpan?: EvidenceSpan;
  /**
   * When the monitor signal ended; null while it goes on. Absent on a fault detected without
   * this knowledge (an older event, a routine).
   */
  signalEnd?: string | null;
};

/** The entry as the contract shows it, without the internal bookkeeping. */
export function toPublicFault({
  honestReason: _honest,
  settings,
  evidenceSpan: _span,
  signalEnd: _end,
  askedAt: _asked,
  ...fault
}: FaultLedgerEntry): FaultEntry {
  return {
    ...fault,
    reasonText: fault.reasonText ?? null,
    evidenceKind: fault.evidenceKind ?? null,
    evidenceCount: fault.evidenceCount ?? 0,
    // Set by code from the weight and the settings kept with the fault, never by the web.
    silentPoints: scoreFault(
      { type: fault.type, reason: "none", weight: fault.weightSnapshot },
      settings ?? DEFAULT_FAULT_SETTINGS,
    ).points,
  };
}

/** A `reason.given` kept by signal, so one that arrives before its fault is not lost. */
export type HeldReason = {
  signalRef: string;
  ticketId: string;
  givenAt: string;
  sourceEventId: string;
};

/** Fields a transition may change besides the status. */
export type FaultPatch = Partial<
  Pick<
    FaultLedgerEntry,
    | "waiver"
    | "systemCause"
    | "points"
    | "outcome"
    | "reasonRef"
    | "signalEnd"
    | "askedAt"
    | "honestReason"
    | "reasonText"
    | "evidenceKind"
    | "evidenceCount"
  >
>;

export type FaultAuditRecord = {
  id: string;
  faultId: string;
  action:
    | "fault.opened"
    | "fault.recorded"
    | "fault.under_review"
    | "fault.final"
    | "fault.waived_system"
    | "fault.signal_ended"
    | "fault.question_delivered"
    | "fault.withdrawal_too_late";
  at: string;
  detail: Record<string, unknown>;
};

export type OwedFaultEvent = {
  entry: FaultLedgerEntry;
  eventType: "fault.opened" | "fault.final";
};

type Stored = OwedFaultEvent & {
  eventPublishedAt: string | null;
  eventClaimed: boolean;
};

export interface FaultStore {
  /** Atomically inserts the entry with its audit record unless (user, signalRef) exists. */
  insertOnce(userId: string, entry: FaultLedgerEntry, audit: FaultAuditRecord): Awaitable<boolean>;
  findBySignal(userId: string, signalRef: string): Awaitable<FaultLedgerEntry | undefined>;
  /**
   * Atomically moves the entry from one of the `from` statuses to `to` with its audit
   * record. Returns undefined when the entry is missing or in another status.
   */
  transition(
    userId: string,
    faultId: string,
    from: readonly FaultLedgerEntry["status"][],
    to: FaultLedgerEntry["status"],
    audit: FaultAuditRecord,
    patch?: FaultPatch,
  ): Awaitable<FaultLedgerEntry | undefined>;
  /** Every user that has at least one ledger entry. */
  listUserIds(): Awaitable<readonly string[]>;
  /** Honest-reason faults of the type with occurredAt in (from, to]. */
  countHonest(userId: string, type: FaultType, from: Date, to: Date): Awaitable<number>;
  claimOwedEvent(userId: string, signalRef: string): Awaitable<OwedFaultEvent | undefined>;
  releaseEventClaim(userId: string, faultId: string): Awaitable<void>;
  markEventPublished(userId: string, faultId: string, at: string): Awaitable<void>;
  /** Keeps the first reason of a signal; a repeat changes nothing. */
  holdReason(userId: string, reason: HeldReason): Awaitable<void>;
  heldReason(userId: string, signalRef: string): Awaitable<HeldReason | undefined>;
  list(userId: string): Awaitable<readonly FaultLedgerEntry[]>;
  /**
   * Newest-first keyset page ordered by (occurredAt, id). `after` is the `next` key of the
   * previous page; `next` is null on the last page. A persistent implementation must back
   * this with an index on (user_id, occurred_at DESC, id DESC).
   */
  listPage(
    userId: string,
    limit: number,
    after: string | null,
  ): Awaitable<{ items: readonly FaultLedgerEntry[]; next: string | null }>;
  audit(userId: string): Awaitable<readonly FaultAuditRecord[]>;
  /** Admin incidents learned from `incident.*` events; inserts or replaces by id. */
  saveIncident(incident: IncidentWindow): Awaitable<void>;
  findIncident(id: string): Awaitable<IncidentWindow | undefined>;
  listIncidents(): Awaitable<readonly IncidentWindow[]>;
  /** A user's special-mode period; a repeat of the same id changes nothing. */
  saveSpecialPeriod(userId: string, period: SpecialPeriod): Awaitable<void>;
  listSpecialPeriods(userId: string): Awaitable<readonly SpecialPeriod[]>;
}

/** Append-only: entries are frozen and the store has no update or delete. */
export class InMemoryFaultStore implements FaultStore {
  private readonly rows = new Map<string, Stored[]>();
  private readonly audits = new Map<string, FaultAuditRecord[]>();
  /** Per-user rows kept sorted by key descending, maintained on insert (the in-memory index). */
  private readonly byRecency = new Map<string, Stored[]>();
  private readonly reasons = new Map<string, HeldReason>();
  private readonly incidents = new Map<string, IncidentWindow>();
  private readonly specialPeriods = new Map<string, SpecialPeriod[]>();

  saveSpecialPeriod(userId: string, period: SpecialPeriod) {
    const list = this.specialPeriods.get(userId) ?? [];
    if (list.some((p) => p.id === period.id)) return;
    this.specialPeriods.set(userId, [...list, Object.freeze(period)]);
  }
  listSpecialPeriods(userId: string) {
    return this.specialPeriods.get(userId) ?? [];
  }

  saveIncident(incident: IncidentWindow) {
    this.incidents.set(incident.id, incident);
  }
  findIncident(id: string) {
    return this.incidents.get(id);
  }
  listIncidents() {
    return [...this.incidents.values()];
  }

  holdReason(userId: string, reason: HeldReason) {
    const key = JSON.stringify([userId, reason.signalRef]);
    if (!this.reasons.has(key)) this.reasons.set(key, Object.freeze(reason));
  }
  heldReason(userId: string, signalRef: string) {
    return this.reasons.get(JSON.stringify([userId, signalRef]));
  }

  insertOnce(userId: string, entry: FaultLedgerEntry, audit: FaultAuditRecord) {
    const list = this.rows.get(userId) ?? [];
    if (list.some((r) => r.entry.signalRef === entry.signalRef)) return false;
    list.push({
      entry: Object.freeze(entry),
      eventType: entry.status === "final" ? "fault.final" : "fault.opened",
      eventPublishedAt: null,
      eventClaimed: false,
    });
    this.rows.set(userId, list);
    const index = this.byRecency.get(userId) ?? [];
    const row = list[list.length - 1]!;
    // Binary search for the first position whose key is smaller (descending order).
    let lo = 0;
    let hi = index.length;
    const key = faultPageKey(entry);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (faultPageKey(index[mid]!.entry) > key) lo = mid + 1;
      else hi = mid;
    }
    index.splice(lo, 0, row);
    this.byRecency.set(userId, index);
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return true;
  }
  findBySignal(userId: string, signalRef: string) {
    return this.rows.get(userId)?.find((r) => r.entry.signalRef === signalRef)?.entry;
  }
  transition(
    userId: string,
    faultId: string,
    from: readonly FaultLedgerEntry["status"][],
    to: FaultLedgerEntry["status"],
    audit: FaultAuditRecord,
    patch?: FaultPatch,
  ) {
    const row = this.rows.get(userId)?.find((r) => r.entry.id === faultId);
    if (!row || !from.includes(row.entry.status)) return undefined;
    row.entry = Object.freeze({ ...row.entry, ...patch, status: to });
    this.audits.set(userId, [...(this.audits.get(userId) ?? []), Object.freeze(audit)]);
    return row.entry;
  }
  listUserIds() {
    return [...this.rows.keys()];
  }
  countHonest(userId: string, type: FaultType, from: Date, to: Date) {
    return (this.rows.get(userId) ?? []).filter((r) => {
      const t = Date.parse(r.entry.occurredAt);
      return (
        r.entry.type === type && r.entry.honestReason && t > from.getTime() && t <= to.getTime()
      );
    }).length;
  }
  claimOwedEvent(userId: string, signalRef: string) {
    const row = this.rows.get(userId)?.find((r) => r.entry.signalRef === signalRef);
    if (!row || row.eventPublishedAt !== null || row.eventClaimed) return undefined;
    row.eventClaimed = true;
    return row;
  }
  releaseEventClaim(_userId: string, faultId: string) {
    for (const list of this.rows.values())
      for (const r of list) if (r.entry.id === faultId) r.eventClaimed = false;
  }
  markEventPublished(_userId: string, faultId: string, at: string) {
    for (const list of this.rows.values())
      for (const r of list) if (r.entry.id === faultId) r.eventPublishedAt = at;
  }
  list(userId: string) {
    return (this.rows.get(userId) ?? []).map((r) => r.entry);
  }
  listPage(userId: string, limit: number, after: string | null) {
    const index = this.byRecency.get(userId) ?? [];
    let lo = 0;
    if (after !== null) {
      let hi = index.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (faultPageKey(index[mid]!.entry) >= after) lo = mid + 1;
        else hi = mid;
      }
    }
    const items = index.slice(lo, lo + limit).map((r) => r.entry);
    const last = items[items.length - 1];
    const next = last !== undefined && lo + limit < index.length ? faultPageKey(last) : null;
    return { items, next };
  }
  audit(userId: string) {
    return this.audits.get(userId) ?? [];
  }
}

/** The faults of a missed routine: no urgent message asks about them, `rules` does (ADR 0148). */
const ROUTINE_FAULT_TYPES: ReadonlySet<FaultType> = new Set([
  "wake_late",
  "bedtime_missed",
  "routine_missed",
]);

/** What the question about a routine fault is made of. */
export type FaultQuestion = Pick<FaultEntry, "id" | "type" | "occurredAt" | "faultDeadline">;

export type FaultServiceDeps = {
  store: FaultStore;
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** Settings in force at `at` (point-in-time); registry defaults when absent. */
  readSettings?: (userId: string, at: Date) => Promise<FaultSettings>;
  /** Admin incidents known to the service (declared, active, ended, cancelled). */
  listIncidents?: (userId: string) => Promise<readonly IncidentWindow[]>;
  /** The close of the week a fault belongs to; UTC weeks starting on Monday when absent. */
  weekCloseOf?: (userId: string, occurredAt: Date) => Promise<Date>;
  /** First local day (`YYYY-MM-DD`) of the user's week containing a time; UTC Monday weeks when absent. */
  weekFirstDayOf?: (userId: string, occurredAt: Date) => Promise<string>;
  newId?: () => string;
  onPublishError?: (err: unknown) => void;
  /**
   * True once every event published to `rules` up to `upTo` has been consumed. Absent when
   * events are delivered directly, with nothing in between that could hold one back.
   */
  reasonsConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  /**
   * The same for the events that waive faults (incidents and special modes). Every fault waits
   * for these before the settle job makes it final, also one that has its reason.
   */
  waiversConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  /** Whether the routine events, which may take a fault back, are read up to a time. */
  withdrawalsConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  onConsumptionCheckError?: (err: unknown) => void;
  /**
   * Asks the user for the reason of a routine fault. Resolves with the instant the chat took the
   * question, or null while it has not. Absent, no routine fault is asked about or ever silent.
   */
  askReason?: (userId: string, question: FaultQuestion) => Promise<Date | null>;
  onAskError?: (err: unknown) => void;
};

export type AnswerInput = {
  /** The reason given on the card; null keeps the reason already on the fault. */
  reasonRef: string | null;
  /** Valid evidence files sent with the answer (the upload checks format and size). */
  evidenceCount: number;
  /** The reason as typed (the typed answer); it replaces a monitor ticket as the reason. */
  reasonText?: string;
  /** The kind of evidence the user chose; null or absent when none was sent. */
  evidenceKind?: EvidenceKind | null;
};

export type FaultActionError =
  | "rules.fault_not_found"
  | "rules.fault_final"
  | "rules.reason_required"
  | "rules.fault_not_under_review";

export type FaultActionResult =
  { ok: true; fault: FaultLedgerEntry } | { ok: false; error: FaultActionError };

/** Every method takes `now`; nothing here reads the system clock. */
export function createFaultService(deps: FaultServiceDeps) {
  const newId = deps.newId ?? randomUUID;
  const listIncidents = deps.listIncidents ?? (async () => []);
  const readSettings = deps.readSettings ?? (async () => DEFAULT_FAULT_SETTINGS);
  const weekCloseOf = deps.weekCloseOf ?? (async (_u: string, at: Date) => defaultWeekClose(at));
  const weekFirstDayOf =
    deps.weekFirstDayOf ??
    (async (_u: string, at: Date) =>
      new Date(defaultWeekClose(at).getTime() - WEEK_MS).toISOString().slice(0, 10));
  const allIncidents = async (userId: string): Promise<readonly IncidentWindow[]> => [
    ...(await deps.store.listIncidents()),
    ...(await listIncidents(userId)),
  ];

  function opened(e: FaultLedgerEntry): EventPayload<"fault.opened"> {
    return {
      faultId: e.id,
      type: e.type,
      occurredAt: e.occurredAt,
      faultDeadline: e.faultDeadline,
    };
  }
  function finalPayload(e: FaultLedgerEntry): EventPayload<"fault.final"> {
    return {
      faultId: e.id,
      outcome: e.outcome ?? "kept",
      points: e.points,
      cause: e.outcome === "waived_system" ? e.waiver : null,
    };
  }

  /** Best-effort publish of a state change; the ledger and its audit record are already written. */
  async function emitNow(
    userId: string,
    id: string,
    type: "fault.recorded" | "fault.under_review" | "fault.final",
    entry: FaultLedgerEntry,
    now: Date,
  ): Promise<void> {
    const payload =
      type === "fault.recorded"
        ? ({
            faultId: entry.id,
            type: entry.type,
            points: entry.points,
            occurredAt: entry.occurredAt,
          } satisfies EventPayload<"fault.recorded">)
        : type === "fault.under_review"
          ? ({ faultId: entry.id } satisfies EventPayload<"fault.under_review">)
          : finalPayload(entry);
    try {
      await deps.publish?.({
        id,
        userId,
        schemaVersion: EVENT_SCHEMA_VERSION,
        type,
        occurredAt: now.toISOString(),
        payload,
      } as EventEnvelope);
    } catch (err) {
      deps.onPublishError?.(err);
    }
  }

  async function emitOwed(userId: string, signalRef: string, now: Date): Promise<void> {
    const row = await deps.store.claimOwedEvent(userId, signalRef);
    if (!row) return;
    const e = row.entry;
    // Deterministic id per fault: a retry after an ambiguous publish carries the same id,
    // so the bus can deduplicate it.
    const eventId = `${row.eventType === "fault.opened" ? "fault-opened" : "fault-final"}-${e.id}`;
    const base = { id: eventId, userId, schemaVersion: EVENT_SCHEMA_VERSION };
    const event =
      row.eventType === "fault.opened"
        ? { ...base, type: "fault.opened", occurredAt: now.toISOString(), payload: opened(e) }
        : { ...base, type: "fault.final", occurredAt: now.toISOString(), payload: finalPayload(e) };
    try {
      await deps.publish?.(event as EventEnvelope);
      await deps.store.markEventPublished(userId, e.id, now.toISOString());
    } catch (err) {
      await deps.store.releaseEventClaim(userId, e.id);
      deps.onPublishError?.(err);
    }
  }

  const audit = (
    faultId: string,
    action: FaultAuditRecord["action"],
    now: Date,
    detail: Record<string, unknown>,
  ): FaultAuditRecord => ({
    id: newId(),
    faultId,
    action,
    at: now.toISOString(),
    detail,
  });

  const find = async (userId: string, faultId: string) =>
    (await deps.store.list(userId)).find((f) => f.id === faultId);

  /** The settings in force when the fault happened. */
  const settingsFor = async (userId: string, f: FaultLedgerEntry) =>
    f.settings ?? (await readSettings(userId, new Date(f.occurredAt)));

  /**
   * Per user: every write to an open fault reads the record, counts the honest reasons and
   * writes as one step, so nothing is scored from a copy that another write has replaced.
   */
  const oneAtATime = createKeyedQueue();

  /**
   * Users who had a fault detected in this process. A user's first fault may still be on its way
   * into the ledger when an incident for every user arrives.
   */
  const openingUsers = new Set<string>();

  async function withinQuota(userId: string, f: FaultLedgerEntry, settings: FaultSettings) {
    const to = new Date(f.occurredAt);
    const from = new Date(to.getTime() - WEEK_MS);
    return (await deps.store.countHonest(userId, f.type, from, to)) < settings.quotaPerWeek;
  }

  /**
   * Records an open fault with the reason held for its signal, if the reason was given before
   * the fault's deadline. The time it was given counts, not the time it was delivered.
   * The caller holds the user's queue.
   */
  async function writeHeldReason(
    userId: string,
    signalRef: string,
    now: Date,
  ): Promise<FaultLedgerEntry | undefined> {
    const held = await deps.store.heldReason(userId, signalRef);
    if (!held) return undefined;
    const f = await deps.store.findBySignal(userId, signalRef);
    if (!f || f.reasonRef !== null || f.status === "final") return undefined;
    if (Date.parse(held.givenAt) >= Date.parse(f.faultDeadline)) return undefined;
    const settings = await settingsFor(userId, f);
    const honest = f.honestReason || (await withinQuota(userId, f, settings));
    const { points } = scoreFault(
      { type: f.type, reason: honest ? "honest" : "quota_exceeded", weight: f.weightSnapshot },
      settings,
    );
    return deps.store.transition(
      userId,
      f.id,
      ["pending_reason", "recorded"],
      "recorded",
      audit(f.id, "fault.recorded", now, {
        from: f.status,
        reasonRef: held.ticketId,
        givenAt: held.givenAt,
        sourceEventId: held.sourceEventId,
        honest,
        points,
      }),
      { reasonRef: held.ticketId, honestReason: honest, points },
    );
  }

  const emitRecorded = (userId: string, f: FaultLedgerEntry, now: Date) =>
    emitNow(userId, `fault-recorded-${f.id}-${now.getTime()}`, "fault.recorded", f, now);

  async function applyHeldReason(userId: string, signalRef: string, now: Date): Promise<boolean> {
    const moved = await oneAtATime(userId, () => writeHeldReason(userId, signalRef, now));
    if (!moved) return false;
    await emitRecorded(userId, moved, now);
    return true;
  }

  /** Full points of a fault nobody answered. */
  const fullPoints = (f: FaultLedgerEntry, settings: FaultSettings) =>
    scoreFault({ type: f.type, reason: "none", weight: f.weightSnapshot }, settings).points;

  const isOpen = (f: FaultLedgerEntry) => f.status === "pending_reason" || f.status === "recorded";
  const pastDeadline = (f: FaultLedgerEntry, now: Date) =>
    now.getTime() >= Date.parse(f.faultDeadline);

  /** No answer from the bus counts as "not yet". */
  async function consumed(
    check: ((upTo: Date) => Promise<boolean>) | undefined,
    upTo: Date,
  ): Promise<boolean> {
    if (!check) return true;
    try {
      return await check(upTo);
    } catch (err) {
      deps.onConsumptionCheckError?.(err);
      return false;
    }
  }

  /**
   * False while a reason given before the deadline may still be on its way. A fault that has its
   * reason waits for no other: a later one changes nothing.
   */
  async function noReasonOnItsWay(f: FaultLedgerEntry, now: Date): Promise<boolean> {
    if (!deps.reasonsConsumedUpTo || f.reasonRef !== null) return true;
    const upTo = new Date(Date.parse(f.faultDeadline) + REASON_ARRIVAL_GRACE_MS);
    if (now.getTime() < upTo.getTime()) return false;
    return consumed(deps.reasonsConsumedUpTo, upTo);
  }

  /** The points of an unanswered fault at its deadline: none unless the user could answer. */
  const unansweredPoints = (f: FaultLedgerEntry, settings: FaultSettings) =>
    silentAtDeadline(f, settings.urgentSilentAfterSeconds) ? fullPoints(f, settings) : 0;

  /**
   * Pending or recorded fault whose deadline passed becomes final with the points it has, after
   * any reason still held for its signal, and only once no reason given in time and no waiver
   * published up to `now` can still be queued. `seen` only selects the fault: it may be out of date.
   */
  async function settleOne(userId: string, seen: FaultLedgerEntry, now: Date): Promise<boolean> {
    if (!isOpen(seen) || !pastDeadline(seen, now)) return false;
    // Asked before the queue: what was consumed by now is held and read inside it.
    if (!(await noReasonOnItsWay(seen, now))) return false;
    // A queued waiver applies however late it was published: up to now, not up to the deadline.
    if (!(await consumed(deps.waiversConsumedUpTo, now))) return false;
    if (!(await consumed(deps.withdrawalsConsumedUpTo, now))) return false;
    const { recorded, settled } = await oneAtATime(userId, async () => {
      const recorded = await writeHeldReason(userId, seen.signalRef, now);
      const f = await deps.store.findBySignal(userId, seen.signalRef);
      if (!f || !isOpen(f)) return { recorded, settled: undefined };
      const points =
        f.status === "pending_reason"
          ? unansweredPoints(f, await settingsFor(userId, f))
          : f.points;
      const settled = await deps.store.transition(
        userId,
        f.id,
        [f.status],
        "final",
        audit(f.id, "fault.final", now, { outcome: "kept", from: f.status, points }),
        { outcome: "kept", points },
      );
      return { recorded, settled };
    });
    if (recorded) await emitRecorded(userId, recorded, now);
    if (!settled) return false;
    await emitNow(userId, `fault-final-${settled.id}`, "fault.final", settled, now);
    return true;
  }

  /**
   * Asks about a pending routine fault nobody was asked about, until its deadline. The send is
   * outside the user's queue, so a slow chat never holds up an answer.
   */
  async function askOne(userId: string, seen: FaultLedgerEntry, now: Date): Promise<void> {
    if (!deps.askReason || !ROUTINE_FAULT_TYPES.has(seen.type)) return;
    if (seen.status !== "pending_reason" || seen.askedAt !== null || pastDeadline(seen, now))
      return;
    // It may have been answered or waived since the job listed it.
    const current = await deps.store.findBySignal(userId, seen.signalRef);
    if (current?.status !== "pending_reason" || current.askedAt !== null) return;
    let deliveredAt: Date | null;
    try {
      const { id, type, occurredAt, faultDeadline } = current;
      deliveredAt = await deps.askReason(userId, { id, type, occurredAt, faultDeadline });
    } catch (err) {
      deps.onAskError?.(err);
      return;
    }
    if (!deliveredAt) return;
    const askedAt =
      deliveredAt.getTime() > Date.parse(current.occurredAt)
        ? deliveredAt.toISOString()
        : current.occurredAt;
    await oneAtATime(userId, async () => {
      const f = await deps.store.findBySignal(userId, seen.signalRef);
      if (f?.status !== "pending_reason" || f.askedAt !== null) return;
      await deps.store.transition(
        userId,
        f.id,
        [f.status],
        f.status,
        audit(f.id, "fault.question_delivered", now, { askedAt }),
        { askedAt },
      );
    });
  }

  /**
   * A `pending_reason` fault left silent for `monitor.urgent_silent_fault_after_seconds` since the
   * question was delivered is recorded with full points, unless a reason is held for it: then the
   * reason is recorded instead. A question never delivered never times out.
   */
  async function timeOutOne(userId: string, seen: FaultLedgerEntry, now: Date): Promise<boolean> {
    if (seen.status !== "pending_reason") return false;
    const settings = await settingsFor(userId, seen);
    const limit = silentAt(seen, settings.urgentSilentAfterSeconds);
    // Past the deadline the settlement decides.
    if (limit === null || limit > Date.parse(seen.faultDeadline) || now.getTime() < limit) {
      return false;
    }
    const { recorded, timedOut } = await oneAtATime(userId, async () => {
      const recorded = await writeHeldReason(userId, seen.signalRef, now);
      if (recorded) return { recorded, timedOut: undefined };
      const points = fullPoints(seen, settings);
      const timedOut = await deps.store.transition(
        userId,
        seen.id,
        ["pending_reason"],
        "recorded",
        audit(seen.id, "fault.recorded", now, { cause: "silent_timeout", points }),
        { points },
      );
      return { recorded, timedOut };
    });
    if (recorded) await emitRecorded(userId, recorded, now);
    if (!timedOut) return false;
    await emitNow(userId, `fault-recorded-${timedOut.id}`, "fault.recorded", timedOut, now);
    return true;
  }

  /**
   * Makes one open fault `final` and `waived_system`; undefined when it is final already. The
   * points it would have had stay on the entry for the weekly report. No waiver card is used.
   * The caller holds the user's queue.
   */
  async function writeWaiver(
    userId: string,
    signalRef: string,
    settings: FaultSettings,
    waiver: { waiver: "admin_incident" | "special_mode" | "misread"; systemCause: string },
    detail: Record<string, unknown>,
    now: Date,
  ): Promise<FaultLedgerEntry | undefined> {
    const f = await deps.store.findBySignal(userId, signalRef);
    if (!f || f.status === "final") return undefined;
    const points = f.status === "recorded" ? f.points : fullPoints(f, settings);
    return deps.store.transition(
      userId,
      f.id,
      ["pending_reason", "recorded", "under_review"],
      "final",
      audit(f.id, "fault.waived_system", now, { ...detail, from: f.status, points }),
      { outcome: "waived_system", ...waiver, points },
    );
  }

  /**
   * Waives the user's open faults (pending, recorded or under review) that fall in the
   * incident window. Only a move to `final` is allowed, so a repeat finds nothing to do.
   */
  async function waiveOverlapping(
    userId: string,
    incident: IncidentWindow,
    sourceEventId: string,
    now: Date,
  ): Promise<number> {
    // Waits for a fault being opened: one opened earlier is listed below, a later one sees the
    // incident itself.
    await oneAtATime(userId, async () => undefined);
    let waived = 0;
    for (const seen of await deps.store.list(userId)) {
      if (seen.status === "final") continue;
      if (!findCoveringIncident(seen.occurredAt, userId, [incident])) continue;
      const settings = await settingsFor(userId, seen);
      if (!(settings.incidentWaiver ?? DEFAULT_FAULT_SETTINGS.incidentWaiver)) continue;
      const moved = await oneAtATime(userId, () =>
        writeWaiver(
          userId,
          seen.signalRef,
          settings,
          { waiver: "admin_incident", systemCause: `incident:${incident.id}` },
          { sourceEventId, incidentId: incident.id },
          now,
        ),
      );
      if (!moved) continue;
      waived++;
      await emitNow(userId, `fault-final-${moved.id}`, "fault.final", moved, now);
    }
    return waived;
  }

  /** Applies an `incident.*` event to the stored window; returns the one that now waives. */
  async function rememberIncident(event: EventEnvelope): Promise<IncidentWindow | undefined> {
    if (event.type === "incident.declared") {
      const p = event.payload as EventPayload<"incident.declared">;
      const prior = await deps.store.findIncident(p.incidentId);
      if (prior && (prior.state === "cancelled" || prior.state === "ended")) return undefined;
      const incident: IncidentWindow = {
        id: p.incidentId,
        state: "declared",
        startsAt: p.startsAt,
        endsAt: p.endsAt,
        scope: p.scope,
      };
      await deps.store.saveIncident(incident);
      return incident;
    }
    if (event.type === "incident.ended") {
      const p = event.payload as EventPayload<"incident.ended">;
      const prior = await deps.store.findIncident(p.incidentId);
      if (!prior || prior.state === "cancelled") return undefined;
      const incident: IncidentWindow = { ...prior, state: "ended", endsAt: p.endsAt };
      await deps.store.saveIncident(incident);
      return incident;
    }
    if (event.type === "incident.cancelled") {
      const p = event.payload as EventPayload<"incident.cancelled">;
      const prior = await deps.store.findIncident(p.incidentId);
      if (prior) await deps.store.saveIncident({ ...prior, state: "cancelled" });
    }
    return undefined;
  }

  async function openFault(
    event: EventEnvelope,
    now: Date,
    extra: {
      evidenceSpan?: EvidenceSpan;
      auditDetail?: Record<string, unknown>;
      /** When the user was asked; null until the question is delivered. */
      askedAt: string | null;
      /** A fault taken back before it got here: opened already waived. */
      withdrawn?: { systemCause: string };
    },
  ): Promise<{ status: FaultLedgerEntry["status"]; duplicate: boolean }> {
    const { userId } = event;
    const p = event.payload as EventPayload<"fault.detected">;
    const existing = await deps.store.findBySignal(userId, p.signalRef);
    if (existing) {
      await emitOwed(userId, p.signalRef, now);
      const applied = await applyHeldReason(userId, p.signalRef, now);
      return { status: applied ? "recorded" : existing.status, duplicate: true };
    }

    const occurredAt = new Date(p.occurredAt);
    const settings = await readSettings(userId, occurredAt);
    openingUsers.add(userId);
    const { id, entry, status, inserted } = await oneAtATime(userId, async () => {
      let reason: FaultReasonKind = "none";
      if (p.reason === "given") {
        const used = await deps.store.countHonest(
          userId,
          p.type,
          new Date(occurredAt.getTime() - WEEK_MS),
          occurredAt,
        );
        reason = used >= settings.quotaPerWeek ? "quota_exceeded" : "honest";
      }
      const { weightSnapshot, points } = scoreFault(
        { type: p.type, reason, weight: p.weight },
        settings,
      );
      const incident =
        !p.overlapsOutage && (settings.incidentWaiver ?? DEFAULT_FAULT_SETTINGS.incidentWaiver)
          ? findCoveringIncident(p.occurredAt, userId, await allIncidents(userId))
          : undefined;
      const period =
        p.overlapsOutage || incident !== undefined
          ? undefined
          : findCoveringSpecialPeriod(p.occurredAt, await deps.store.listSpecialPeriods(userId));
      const waived =
        extra.withdrawn !== undefined ||
        p.overlapsOutage ||
        incident !== undefined ||
        period !== undefined;
      const status: FaultLedgerEntry["status"] = waived
        ? "final"
        : p.reason === "given"
          ? "recorded"
          : "pending_reason";
      const faultDeadline = computeFaultDeadline({
        occurredAt,
        weekCloseAt: await weekCloseOf(userId, occurredAt),
        minAnswerHours: settings.minAnswerHours,
      }).toISOString();
      const id = newId();
      const entry: FaultLedgerEntry = {
        id,
        type: p.type,
        occurredAt: p.occurredAt,
        askedAt: extra.askedAt,
        signalRef: p.signalRef,
        reasonRef: p.reasonRef,
        weightSnapshot,
        // No points are counted before the fault is answered or times out.
        points: status === "pending_reason" ? 0 : points,
        status,
        outcome: waived ? "waived_system" : null,
        faultDeadline,
        waiver: !waived
          ? null
          : extra.withdrawn
            ? "misread"
            : incident
              ? "admin_incident"
              : period
                ? "special_mode"
                : "heartbeat_gap_outage",
        systemCause: !waived
          ? null
          : extra.withdrawn
            ? extra.withdrawn.systemCause
            : incident
              ? `incident:${incident.id}`
              : period
                ? `special_mode:${period.id}`
                : "overlaps_outage",
        ...(p.sessionId !== undefined ? { sessionId: p.sessionId } : {}),
        block: p.block ? blockFacts(p.block) : null,
        weekFirstDay: await weekFirstDayOf(userId, occurredAt),
        honestReason: reason === "honest",
        // Without a reader there is nothing of the user's to keep.
        ...(deps.readSettings ? { settings } : {}),
        ...(extra.evidenceSpan ? { evidenceSpan: extra.evidenceSpan } : {}),
        ...(p.signalEndedAt !== undefined ? { signalEnd: p.signalEndedAt } : {}),
      };
      const record = audit(id, waived ? "fault.waived_system" : "fault.opened", now, {
        sourceEventId: event.id,
        signalRef: p.signalRef,
        reason,
        weightSnapshot,
        points: entry.points,
        incidentId: incident?.id ?? null,
        ...(period ? { periodId: period.id } : {}),
        faultDeadline,
        ...extra.auditDetail,
      });
      const inserted = await deps.store.insertOnce(userId, entry, record);
      return { id, entry, status, inserted };
    });
    await emitOwed(userId, p.signalRef, now);
    if (inserted && status === "recorded") {
      const moved = (await find(userId, id))!;
      await emitNow(userId, `fault-recorded-${id}`, "fault.recorded", moved, now);
    }
    const applied = await applyHeldReason(userId, p.signalRef, now);
    return { status: applied ? "recorded" : entry.status, duplicate: !inserted };
  }

  /** The `fault.detected` a routine report stands for, with the period evidence covers. */
  async function routineFault(event: EventEnvelope) {
    const p = event.payload as EventPayload<"routine.late_detected">;
    // The wake grace in force then bounds what a wake-up photo can prove.
    const settings = await readSettings(event.userId, new Date(p.occurredAt));
    const { signalRef, evidenceSpan } = routineSignal(event, settings.wakeGraceMinutes);
    const detected: EventPayload<"fault.detected"> = {
      signalRef,
      type: p.faultType,
      occurredAt: p.occurredAt,
      reason: "none",
      reasonRef: null,
      reasonKind: null,
      overlapsOutage: false,
      ...(p.weight !== undefined ? { weight: p.weight } : {}),
    };
    return {
      signalRef,
      evidenceSpan,
      detected: { ...event, type: "fault.detected", payload: detected } as EventEnvelope,
      auditDetail: { routine: p.routine, minutesLate: p.minutesLate },
    };
  }

  return {
    /**
     * Consumes `incident.declared`, `incident.ended` and `incident.cancelled`. Remembers the
     * window (so later faults inside it are waived at detection) and waives the open faults it
     * overlaps. Idempotent: a redelivery changes nothing. A cancelled incident stops waiving
     * new faults; waivers already granted stay (undoing them is a manual decision).
     */
    async onIncidentEvent(event: EventEnvelope, now: Date): Promise<{ waived: number }> {
      // One key for every incident: an `ended` must not overtake its own `declared`.
      const incident = await oneAtATime("\0incidents", () => rememberIncident(event));
      if (!incident) return { waived: 0 };
      const users =
        incident.scope === "all"
          ? [...new Set([...(await deps.store.listUserIds()), ...openingUsers])]
          : [...new Set(incident.scope)];
      let waived = 0;
      for (const userId of users) waived += await waiveOverlapping(userId, incident, event.id, now);
      return { waived };
    },

    /**
     * Consumes `special_mode.started`, also for a retroactive period. Remembers the window (so
     * faults detected later inside it are waived at detection) and waives the user's open faults
     * in it; a final fault is never changed. Idempotent: a redelivery changes nothing.
     */
    async onSpecialModeStarted(event: EventEnvelope, now: Date): Promise<{ waived: number }> {
      const { userId } = event;
      const p = event.payload as EventPayload<"special_mode.started">;
      const period: SpecialPeriod = { id: p.periodId, from: p.from, to: p.to };
      // One step in the user's queue: a fault being opened is either listed here or sees the period.
      const moved = await oneAtATime(userId, async () => {
        await deps.store.saveSpecialPeriod(userId, period);
        const changed: FaultLedgerEntry[] = [];
        for (const seen of await deps.store.list(userId)) {
          if (seen.status === "final") continue;
          if (!findCoveringSpecialPeriod(seen.occurredAt, [period])) continue;
          const f = await writeWaiver(
            userId,
            seen.signalRef,
            await settingsFor(userId, seen),
            { waiver: "special_mode", systemCause: `special_mode:${period.id}` },
            { sourceEventId: event.id, periodId: period.id, cause: "special_mode" },
            now,
          );
          if (f) changed.push(f);
        }
        return changed;
      });
      for (const f of moved) await emitNow(userId, `fault-final-${f.id}`, "fault.final", f, now);
      return { waived: moved.length };
    },

    /**
     * Consumes `fault.detected`: opens one card per signal. A fault with no reason yet is
     * `pending_reason` with no points; one detected with a reason is `recorded` with the honest
     * multiplier; one overlapping an outage or an admin incident is `final` (`waived_system`).
     * The settings in force at `occurredAt` apply.
     */
    onFaultDetected: (event: EventEnvelope, now: Date) => openFault(event, now, { askedAt: null }),

    /**
     * Consumes `urgent.sent`: the first delivery of the question starts the silence limit of its
     * fault (never before the fact). A later delivery changes nothing, nor does a report without
     * `signalRef`. `known` is false while the fault has not been detected here.
     */
    onUrgentSent(event: EventEnvelope, now: Date): Promise<{ known: boolean; applied: boolean }> {
      const { signalRef, channel } = event.payload as EventPayload<"urgent.sent">;
      return oneAtATime(event.userId, async () => {
        if (signalRef === undefined) return { known: true, applied: false };
        const f = await deps.store.findBySignal(event.userId, signalRef);
        if (!f) return { known: false, applied: false };
        if (f.status !== "pending_reason" || f.askedAt !== null) {
          return { known: true, applied: false };
        }
        const askedAt =
          Date.parse(event.occurredAt) > Date.parse(f.occurredAt) ? event.occurredAt : f.occurredAt;
        const moved = await deps.store.transition(
          event.userId,
          f.id,
          [f.status],
          f.status,
          audit(f.id, "fault.question_delivered", now, {
            sourceEventId: event.id,
            channel,
            askedAt,
          }),
          { askedAt },
        );
        return { known: true, applied: moved !== undefined };
      });
    },

    /**
     * Consumes `fault.signal_ended`: keeps the end of the signal on its fault, so evidence is
     * compared with the whole period. The first end stays; a final fault is never changed.
     * `known` is false while the fault has not been detected here.
     */
    onSignalEnded(event: EventEnvelope, now: Date): Promise<{ known: boolean; applied: boolean }> {
      const p = event.payload as EventPayload<"fault.signal_ended">;
      return oneAtATime(event.userId, async () => {
        const f = await deps.store.findBySignal(event.userId, p.signalRef);
        if (!f) return { known: false, applied: false };
        if (f.status === "final" || typeof f.signalEnd === "string") {
          return { known: true, applied: false };
        }
        const moved = await deps.store.transition(
          event.userId,
          f.id,
          [f.status],
          f.status,
          audit(f.id, "fault.signal_ended", now, {
            sourceEventId: event.id,
            endedAt: p.endedAt,
          }),
          { signalEnd: p.endedAt },
        );
        return { known: true, applied: moved !== undefined };
      });
    },

    /**
     * Consumes `routine.late_detected` (only published for a routine at `commit`): the same card
     * and life cycle, `pending_reason` until answered, once per missed routine.
     */
    async onRoutineLate(event: EventEnvelope, now: Date) {
      const { detected, evidenceSpan, auditDetail } = await routineFault(event);
      return openFault(detected, now, {
        evidenceSpan,
        auditDetail,
        // Being reported late is no question: the fault job asks (ADR 0148).
        askedAt: null,
      });
    },

    /**
     * Consumes `routine.late_withdrawn` (ADR 0153): the fault of that report ends `waived_system`
     * as a misread. Heard of before its report, the fault is opened already waived. A fault that
     * is final already is never changed (spec 12 section 2): a week's penalty and reward are
     * computed from final faults only, so an open one was never counted anywhere. `too_late`
     * leaves an audit record of a counted fault that was taken back. Idempotent.
     */
    async onRoutineWithdrawn(
      event: EventEnvelope,
      now: Date,
    ): Promise<{ outcome: "waived" | "already_excluded" | "too_late" }> {
      const { userId } = event;
      const { signalRef, detected, evidenceSpan, auditDetail } = await routineFault(event);
      const systemCause = `late_withdrawn:${event.id}`;
      const opened = await openFault(detected, now, {
        evidenceSpan,
        auditDetail: { ...auditDetail, systemCause },
        askedAt: null,
        withdrawn: { systemCause },
      });
      if (!opened.duplicate) return { outcome: "waived" };

      const { moved, outcome } = await oneAtATime(userId, async () => {
        const f = (await deps.store.findBySignal(userId, signalRef))!;
        if (f.status !== "final") {
          const moved = await writeWaiver(
            userId,
            signalRef,
            await settingsFor(userId, f),
            { waiver: "misread", systemCause },
            { sourceEventId: event.id },
            now,
          );
          return { moved, outcome: "waived" as const };
        }
        if (f.outcome === "waived_system" || f.outcome === "accepted") {
          return { moved: undefined, outcome: "already_excluded" as const };
        }
        const recorded = (await deps.store.audit(userId)).some(
          (r) => r.faultId === f.id && r.action === "fault.withdrawal_too_late",
        );
        if (!recorded) {
          // Final to final with no patch: only the audit record is written.
          await deps.store.transition(
            userId,
            f.id,
            ["final"],
            "final",
            audit(f.id, "fault.withdrawal_too_late", now, {
              sourceEventId: event.id,
              points: f.points,
            }),
          );
        }
        return { moved: undefined, outcome: "too_late" as const };
      });
      if (moved) await emitNow(userId, `fault-final-${moved.id}`, "fault.final", moved, now);
      return { outcome };
    },

    /**
     * Consumes `reason.given` from a monitor ticket: keeps it by `signalRef` and answers the
     * fault of that signal, now or when it is detected. Idempotent: a fault that already holds
     * a reason and one that is final change nothing.
     */
    async onReasonGiven(event: EventEnvelope, now: Date): Promise<{ applied: boolean }> {
      const p = event.payload as EventPayload<"reason.given">;
      await deps.store.holdReason(event.userId, {
        signalRef: p.signalRef,
        ticketId: p.ticketId,
        givenAt: p.givenAt,
        sourceEventId: event.id,
      });
      return { applied: await applyHeldReason(event.userId, p.signalRef, now) };
    },

    /**
     * The reason and the evidence of one action on the fault's card. A reason alone records the
     * fault with the honest multiplier; a reason with at least one valid evidence file moves it
     * to `under_review` (its points are not counted), where more can be added, also a
     * reason without files. Nothing can be added once the deadline passed or the fault is `final`.
     */
    async answer(
      userId: string,
      faultId: string,
      input: AnswerInput,
      now: Date,
    ): Promise<FaultActionResult> {
      let changed: FaultLedgerEntry | undefined;
      const seen = await find(userId, faultId);
      if (!seen) return { ok: false, error: "rules.fault_not_found" };
      await settleOne(userId, seen, now);

      const review = input.evidenceCount > 0;
      const result = await oneAtATime(userId, async (): Promise<FaultActionResult> => {
        const f = (await find(userId, faultId))!;
        // A fault past its deadline takes nothing more, also while it waits to be made final.
        if (f.status === "final" || pastDeadline(f, now)) {
          return { ok: false, error: "rules.fault_final" };
        }
        const reasonText = input.reasonText?.trim();
        if (reasonText === "") return { ok: false, error: "rules.reason_required" };
        // A typed reason is its own record: the fault keeps the text and a fresh reference.
        const reasonRef =
          reasonText !== undefined
            ? (input.reasonRef ?? newId())
            : (input.reasonRef ?? f.reasonRef);
        if (!reasonRef) return { ok: false, error: "rules.reason_required" };
        if (f.status === "under_review") {
          // Nothing new was sent: no write and no audit record.
          if (!review && reasonText === undefined && reasonRef === f.reasonRef) {
            return { ok: true, fault: f };
          }
          // More of the same answer: the state stays, the addition is kept in the ledger.
          // Without files only the reason changes; the evidence fields stay as they are.
          const kind = review ? { evidenceKind: input.evidenceKind ?? null } : {};
          const added = {
            reasonRef,
            ...(reasonText !== undefined ? { reasonText, ...kind } : {}),
            ...(review && f.evidenceCount !== undefined
              ? { evidenceCount: f.evidenceCount + input.evidenceCount }
              : {}),
          };
          const kept = await deps.store.transition(
            userId,
            f.id,
            ["under_review"],
            "under_review",
            audit(f.id, "fault.under_review", now, {
              from: f.status,
              reasonRef,
              evidenceCount: input.evidenceCount,
              ...(reasonText !== undefined ? { reasonText, ...kind } : {}),
              honest: f.honestReason,
              points: f.points,
            }),
            added,
          );
          return kept ? { ok: true, fault: kept } : { ok: false, error: "rules.fault_final" };
        }
        const settings = await settingsFor(userId, f);
        const honest = f.honestReason || (await withinQuota(userId, f, settings));
        const points = review
          ? 0
          : scoreFault(
              {
                type: f.type,
                reason: honest ? "honest" : "quota_exceeded",
                weight: f.weightSnapshot,
              },
              settings,
            ).points;
        const moved = await deps.store.transition(
          userId,
          f.id,
          ["pending_reason", "recorded"],
          review ? "under_review" : "recorded",
          audit(f.id, review ? "fault.under_review" : "fault.recorded", now, {
            from: f.status,
            reasonRef,
            evidenceCount: input.evidenceCount,
            ...(reasonText !== undefined
              ? { reasonText, evidenceKind: input.evidenceKind ?? null }
              : {}),
            honest,
            points,
          }),
          {
            reasonRef,
            honestReason: honest,
            points,
            ...(reasonText !== undefined
              ? {
                  reasonText,
                  evidenceKind: input.evidenceKind ?? null,
                  evidenceCount: input.evidenceCount,
                }
              : {}),
          },
        );
        if (!moved) return { ok: false, error: "rules.fault_final" };
        changed = moved;
        return { ok: true, fault: moved };
      });
      if (changed) {
        await emitNow(
          userId,
          `fault-${review ? "under-review" : "recorded"}-${faultId}-${now.getTime()}`,
          review ? "fault.under_review" : "fault.recorded",
          changed,
          now,
        );
      }
      return result;
    },

    /**
     * Applies the result of `reviewEvidence` to a fault under review: `accepted` cancels the
     * points, `partly_accepted` keeps them at the honest multiplier, `kept` at full points.
     * A review that returns after the deadline finishes first.
     */
    async finishReview(
      userId: string,
      faultId: string,
      outcome: Exclude<FaultOutcome, "waived_system">,
      now: Date,
    ): Promise<FaultActionResult> {
      const f = await find(userId, faultId);
      if (!f) return { ok: false, error: "rules.fault_not_found" };
      if (f.status !== "under_review") return { ok: false, error: "rules.fault_not_under_review" };
      const settings = await settingsFor(userId, f);
      const points =
        outcome === "accepted"
          ? 0
          : scoreFault(
              {
                type: f.type,
                reason: outcome === "partly_accepted" ? "honest" : "none",
                weight: f.weightSnapshot,
              },
              settings,
            ).points;
      const moved = await deps.store.transition(
        userId,
        f.id,
        ["under_review"],
        "final",
        audit(f.id, "fault.final", now, { outcome, from: "under_review", points }),
        { outcome, points },
      );
      if (!moved) return { ok: false, error: "rules.fault_not_under_review" };
      await emitNow(userId, `fault-final-${f.id}`, "fault.final", moved, now);
      return { ok: true, fault: moved };
    },

    /**
     * The periodic job: asks about each routine fault not asked about yet; a `pending_reason` fault left silent for
     * `monitor.urgent_silent_fault_after_seconds` becomes `recorded` with full points, and a
     * pending or recorded fault past its deadline becomes `final`. A fault under review is
     * left to its review. Safe to run repeatedly.
     */
    async runJob(now: Date): Promise<{ timedOut: number; settled: number }> {
      let timedOut = 0;
      let settled = 0;
      for (const userId of await deps.store.listUserIds()) {
        for (const f of await deps.store.list(userId)) {
          await askOne(userId, f, now);
          if (await timeOutOne(userId, f, now)) timedOut++;
          if (await settleOne(userId, f, now)) settled++;
        }
      }
      return { timedOut, settled };
    },

    /** True when every fault that happened in [from, to) is `final`; the week's penalty waits otherwise. */
    async allFinal(userId: string, from: Date, to: Date): Promise<boolean> {
      return (await deps.store.list(userId)).every((f) => {
        const t = Date.parse(f.occurredAt);
        return t < from.getTime() || t >= to.getTime() || f.status === "final";
      });
    },
  };
}

export type FaultService = ReturnType<typeof createFaultService>;

/**
 * Points shown for the running week (ADR 0112): a recorded fault counts at once, a final fault
 * counts unless cancelled. An `under_review` or `pending_reason` fault never counts.
 */
export function countsTowardWeekPoints(f: Pick<FaultEntry, "status" | "outcome">): boolean {
  return f.status === "recorded" || countsTowardWeek(f);
}

/** Points of a fault count toward the week's penalty only when it is final and not cancelled. */
export function countsTowardWeek(f: Pick<FaultEntry, "status" | "outcome">): boolean {
  return f.status === "final" && outcomeCounts(f.outcome);
}
