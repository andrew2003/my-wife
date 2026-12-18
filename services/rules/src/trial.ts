import { randomUUID } from "node:crypto";
import {
  EVENT_SCHEMA_VERSION,
  SETTINGS,
  type EventEnvelope,
  type EventPayload,
} from "@my-wife/contracts";

import { createKeyedQueue, type Awaitable } from "./keyed-queue";
import { nextWeekStart, type Weekday } from "./rule-change";

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

/** Trial settings of one user; every field defaults to the registry value. */
export type TrialSettings = {
  weeks: number;
  installmentsK: number;
  /** @deprecated No review window exists any more; ignored. Kept so older callers still compile. */
  finalAppealHours?: number;
  /** Time zone of the user; week starts are local midnights. Registry default when absent. */
  timeZone?: string;
  /** First day of the budget week. Registry default when absent. */
  weekStartDay?: Weekday;
  /** Gap between installments; one week keeps them aligned with the weekly cycle. */
  installmentIntervalMs?: number;
};

export const DEFAULT_TRIAL_SETTINGS: TrialSettings = {
  weeks: SETTINGS["trial.weeks"].default,
  installmentsK: SETTINGS["trial.installments_k"].default,
  timeZone: SETTINGS["calendar.time_zone"].default,
  weekStartDay: SETTINGS["calendar.week_start_day"].default,
};

export type SuspendedEntry = {
  id: string;
  source: "overspend" | "monitoring" | "routine" | "withdrawal";
  amountVnd: number;
};

export type Installment = { amountVnd: number; dueDate: string };
export type SettlementLine = { entryId: string; installments: Installment[] };

/** The trial clock is independent of cycles: start + `weeks` whole weeks. */
export function computeTrialEnd(start: Date, weeks: number): Date {
  return new Date(start.getTime() + weeks * WEEK_MS);
}

/**
 * The trial starts at the first budget week start strictly after signing (local midnight of the
 * week start day). Faults between signing and that instant are suspended but are not trial weeks.
 */
export function computeTrialStart(
  signedAt: Date,
  settings: Pick<TrialSettings, "timeZone" | "weekStartDay">,
): Date {
  return nextWeekStart(
    signedAt,
    settings.timeZone ?? DEFAULT_TRIAL_SETTINGS.timeZone!,
    settings.weekStartDay ?? DEFAULT_TRIAL_SETTINGS.weekStartDay!,
  );
}

/** True when `at` falls inside a counted trial week (the partial signing week does not count). */
export function isInTrialWeeks(
  trial: Pick<TrialRecord, "startedAt" | "endsAt">,
  at: Date,
): boolean {
  return at.getTime() >= Date.parse(trial.startedAt) && at.getTime() < Date.parse(trial.endsAt);
}

/**
 * Turns suspended entries into a real payment schedule: one payment, or K equal
 * installments (the remainder of the integer split goes to the last one).
 */
export function settleTrial(input: {
  entries: SuspendedEntry[];
  installmentsK: number;
  settledAt: Date;
  installmentIntervalMs?: number;
}): SettlementLine[] {
  const k = input.installmentsK;
  const gap = input.installmentIntervalMs ?? WEEK_MS;
  return input.entries.map((e) => {
    const base = Math.floor(e.amountVnd / k);
    const installments = Array.from({ length: k }, (_, i) => ({
      amountVnd: i === k - 1 ? e.amountVnd - base * (k - 1) : base,
      dueDate: new Date(input.settledAt.getTime() + i * gap).toISOString(),
    }));
    return { entryId: e.id, installments };
  });
}

export type TrialEndReason = "elapsed" | "turned_off" | "account_closing";

/** `ended`: the clock ran out or the trial was turned off; settlement is still to be recorded. */
export type TrialState = "active" | "ended" | "settled";

export type TrialRecord = {
  userId: string;
  settings: TrialSettings;
  /** When the user signed; faults from here to `startedAt` are suspended, not trial weeks. */
  signedAt?: string;
  /** First week start after signing; the counted trial weeks run from here to `endsAt`. */
  startedAt: string;
  endsAt: string;
  state: TrialState;
  /** Why the trial ended; `elapsed` when the clock ran out. */
  endReason?: TrialEndReason;
  suspendedTotalVnd?: number;
  settledTotalVnd?: number;
  startedPublished: boolean;
  endedPublished: boolean;
  settledPublished: boolean;
};

export type LedgerEntry = SuspendedEntry & {
  status: "suspended" | "due";
  installments: Installment[];
};

export interface TrialStore {
  find(userId: string): Awaitable<TrialRecord | undefined>;
  /** Inserts unless the user already has a trial; returns whether it did. */
  create(record: TrialRecord): Awaitable<boolean>;
  update(userId: string, patch: Partial<TrialRecord>): Awaitable<void>;
  /** Users whose trial still has something to do, including suspended entries left after settlement. */
  open(): Awaitable<TrialRecord[]>;
  suspended(userId: string): Awaitable<SuspendedEntry[]>;
  markDue(userId: string, lines: SettlementLine[]): Awaitable<void>;
  /** Adds suspended entries to settle at trial end; an id already present is ignored. */
  addSuspended(userId: string, entries: SuspendedEntry[]): Awaitable<void>;
  /** Sets the amount of a still suspended entry after its penalty was raised. */
  setSuspendedAmount(userId: string, entryId: string, amountVnd: number): Awaitable<void>;
}

/** The trial and its suspended entries, in memory. */
export class InMemoryTrialStore implements TrialStore {
  private readonly trials = new Map<string, TrialRecord>();
  private readonly ledger = new Map<string, LedgerEntry[]>();

  find(userId: string) {
    return this.trials.get(userId);
  }
  create(record: TrialRecord) {
    if (this.trials.has(record.userId)) return false;
    this.trials.set(record.userId, record);
    return true;
  }
  update(userId: string, patch: Partial<TrialRecord>) {
    const row = this.trials.get(userId);
    if (row) Object.assign(row, patch);
  }
  open() {
    // A settled trial stays open while entries are still suspended (added after settlement).
    return [...this.trials.values()].filter(
      (t) =>
        !(t.state === "settled" && t.settledPublished && this.suspended(t.userId).length === 0),
    );
  }
  suspended(userId: string) {
    return (this.ledger.get(userId) ?? []).filter((e) => e.status === "suspended");
  }
  markDue(userId: string, lines: SettlementLine[]) {
    for (const line of lines) {
      const e = (this.ledger.get(userId) ?? []).find((x) => x.id === line.entryId);
      if (e) {
        e.status = "due";
        e.installments = line.installments;
      }
    }
  }
  addSuspended(userId: string, entries: SuspendedEntry[]) {
    const list = this.ledger.get(userId) ?? [];
    for (const e of entries) {
      if (list.some((x) => x.id === e.id)) continue;
      list.push({ ...e, status: "suspended", installments: [] });
    }
    this.ledger.set(userId, list);
  }
  setSuspendedAmount(userId: string, entryId: string, amountVnd: number) {
    const e = (this.ledger.get(userId) ?? []).find((x) => x.id === entryId);
    if (e?.status === "suspended") e.amountVnd = amountVnd;
  }
  entries(userId: string) {
    return this.ledger.get(userId) ?? [];
  }
}

export type TrialServiceDeps = {
  store: TrialStore;
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** Reads the user's trial settings; registry defaults when unavailable. */
  readSettings?: (userId: string) => Promise<TrialSettings>;
  /**
   * Called with the settled lines before the trial ledger is updated, so the penalty ledger
   * can move its entries to `due`. Must be idempotent: a throw leaves the trial unsettled and
   * the next job run tries again.
   */
  onSettled?: (userId: string, lines: SettlementLine[], now: Date) => Promise<void>;
  newId?: () => string;
  onPublishError?: (err: unknown) => void;
};

/** Every method takes `now`; nothing here reads the system clock. */
export function createTrialService(deps: TrialServiceDeps) {
  const newId = deps.newId ?? randomUUID;
  const readSettings = deps.readSettings ?? (async () => DEFAULT_TRIAL_SETTINGS);

  async function emit<T extends "trial.started" | "trial.ended" | "trial.settled">(
    userId: string,
    type: T,
    payload: EventPayload<T>,
    now: Date,
  ): Promise<boolean> {
    try {
      await deps.publish?.({
        id: newId(),
        type,
        userId,
        occurredAt: now.toISOString(),
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload,
      } as EventEnvelope);
      return true;
    } catch (err) {
      deps.onPublishError?.(err);
      return false;
    }
  }

  const oneAtATime = createKeyedQueue();

  /** Writes the change and applies it to the copy in hand. */
  async function patch(t: TrialRecord, change: Partial<TrialRecord>): Promise<void> {
    await deps.store.update(t.userId, change);
    Object.assign(t, change);
  }

  /** Suspended entries that may be settled now. */
  async function settleable(userId: string): Promise<SuspendedEntry[]> {
    return [...(await deps.store.suspended(userId))];
  }

  /** Settles the given entries; false when the penalty ledger failed and the run must retry. */
  async function settleEntries(
    t: TrialRecord,
    entries: SuspendedEntry[],
    now: Date,
    /** Written before the entries leave `suspended`, so a crash cannot lose it. */
    beforeMarkDue?: (lines: SettlementLine[]) => Promise<void>,
  ): Promise<boolean> {
    const lines = settleTrial({
      entries,
      installmentsK: t.settings.installmentsK,
      settledAt: now,
      installmentIntervalMs: t.settings.installmentIntervalMs,
    });
    try {
      await deps.onSettled?.(t.userId, lines, now);
    } catch (err) {
      deps.onPublishError?.(err);
      return false;
    }
    await beforeMarkDue?.(lines);
    await deps.store.markDue(t.userId, lines);
    return true;
  }

  async function advance(t: TrialRecord, now: Date): Promise<void> {
    const { userId } = t;
    if (!t.startedPublished) {
      const ok = await emit(
        userId,
        "trial.started",
        {
          weeks: t.settings.weeks,
          installmentsK: t.settings.installmentsK,
          endsAt: t.endsAt,
        },
        now,
      );
      if (!ok) return;
      await patch(t, { startedPublished: true });
    }
    if (t.state === "active" && now.getTime() >= Date.parse(t.endsAt)) {
      const total = (await settleable(userId)).reduce((sum, e) => sum + e.amountVnd, 0);
      await patch(t, { state: "ended", endReason: "elapsed", suspendedTotalVnd: total });
    }
    if (t.state === "ended" && !t.endedPublished) {
      const ok = await emit(
        userId,
        "trial.ended",
        {
          reason: t.endReason ?? "elapsed",
          suspendedTotalVnd: t.suspendedTotalVnd ?? 0,
          // No review window: every fault is already final, so the window closes at the end.
          finalAppealEndsAt: t.endsAt,
        },
        now,
      );
      if (!ok) return;
      await patch(t, { endedPublished: true });
    }
    if (t.state === "ended" && t.endedPublished) {
      const entries = await settleable(userId);
      const byId = new Map(entries.map((e) => [e.id, e.amountVnd]));
      const settled = await settleEntries(t, entries, now, (lines) =>
        patch(t, {
          state: "settled",
          settledTotalVnd: lines.reduce((s, l) => s + (byId.get(l.entryId) ?? 0), 0),
        }),
      );
      if (!settled) return;
    }
    if (t.state === "settled" && !t.settledPublished) {
      const ok = await emit(
        userId,
        "trial.settled",
        { totalVnd: t.settledTotalVnd ?? 0, installmentsK: t.settings.installmentsK },
        now,
      );
      if (ok) await patch(t, { settledPublished: true });
    }
    // Entries released from an appeal after settlement are settled by the same rules; the
    // trial.settled event is not repeated (it carries the total settled at the end).
    if (t.state === "settled" && t.settledPublished) {
      const late = await settleable(userId);
      if (late.length > 0) await settleEntries(t, late, now);
    }
  }

  async function start(event: EventEnvelope, now: Date): Promise<{ started: boolean }> {
    const { userId } = event;
    if (await deps.store.find(userId)) return { started: false };
    const settings = await readSettings(userId);
    const startsAt = computeTrialStart(now, settings);
    const record: TrialRecord = {
      userId,
      settings,
      signedAt: now.toISOString(),
      startedAt: startsAt.toISOString(),
      endsAt: computeTrialEnd(startsAt, settings.weeks).toISOString(),
      state: "active",
      startedPublished: false,
      endedPublished: false,
      settledPublished: false,
    };
    if (!(await deps.store.create(record))) return { started: false };
    await advance(record, now);
    return { started: true };
  }

  async function turnOff(
    userId: string,
    reason: Exclude<TrialEndReason, "elapsed">,
    now: Date,
  ): Promise<{ ended: boolean }> {
    const t = await deps.store.find(userId);
    if (!t || t.state !== "active") return { ended: false };
    const total = (await settleable(userId)).reduce((sum, e) => sum + e.amountVnd, 0);
    await patch(t, {
      state: "ended",
      endReason: reason,
      endsAt: now.toISOString(),
      suspendedTotalVnd: total,
    });
    await advance(t, now);
    return { ended: true };
  }

  return {
    /** Starts the user's one trial; later contracts (other cycles) do not restart it. */
    onContractSigned: (event: EventEnvelope, now: Date) =>
      oneAtATime(event.userId, () => start(event, now)),
    /**
     * Turning the trial off (or closing the account) ends it immediately: `trial.ended` carries
     * the reason and the suspended totals become due in the same run, with no review window.
     */
    endEarly: (userId: string, reason: Exclude<TrialEndReason, "elapsed">, now: Date) =>
      oneAtATime(userId, () => turnOff(userId, reason, now)),
    /** The trial job: run with an injected `now` (test-kit clock in scenarios). */
    async runJob(now: Date): Promise<void> {
      for (const { userId } of await deps.store.open()) {
        await oneAtATime(userId, async () => {
          const t = await deps.store.find(userId);
          if (t) await advance(t, now);
        });
      }
    },
  };
}

export type TrialService = ReturnType<typeof createTrialService>;
