import type {
  ActionItemReport,
  CalendarProvider,
  CalendarProviderStatus,
} from "@my-wife/contracts";
import {
  actionItemsFor,
  failedRow,
  notConnectedItem,
  rowFrom,
  type ProviderReconciliation,
  type ReconciliationReport,
} from "./calendar-reconciliation";
import type { CalendarItem, ProviderCalendar } from "./calendar-providers";

/** The user's `sync.calendar_content`; one setting for every provider. */
export type CalendarContent = { blocks: boolean; routines: boolean; reminder_minutes: number };

/** A schedule entry before the content setting is applied. */
export type CalendarSource = CalendarItem & { kind: "block" | "routine" };

export type ProviderResult = {
  provider: CalendarProvider;
  ok: boolean;
  at: string;
  error?: string;
};

export type CalendarCoordinatorDeps = {
  providers: Partial<Record<CalendarProvider, ProviderCalendar>>;
  /** The user's `sync.calendar_providers`. */
  chosen(userId: string): Promise<CalendarProvider[]>;
  /** Tasks and routine blocks of the horizon, already with solar dates. */
  source(userId: string, now: Date): Promise<CalendarSource[]>;
  content(userId: string): Promise<CalendarContent>;
  /** The user's `sync.calendar_auto_interval_minutes`. */
  autoIntervalMinutes(userId: string): Promise<number>;
  /** Whether the user has a working link or credentials for the provider; default: not connected. */
  connected?(userId: string, provider: CalendarProvider): Promise<boolean>;
  /** Receives the complete open set after every sync, to hand it to `notify`. */
  publishActionItems?(userId: string, items: ActionItemReport[]): Promise<void>;
};

/** Applies the one content setting to the schedule; the result is the same for every provider. */
export function selectContent(source: CalendarSource[], content: CalendarContent): CalendarItem[] {
  return source
    .filter((s) => (s.kind === "block" ? content.blocks : content.routines))
    .map(({ kind: _kind, ...item }) => ({
      ...item,
      ...(content.reminder_minutes > 0 ? { reminderMinutes: content.reminder_minutes } : {}),
    }));
}

/** Runs calendar syncs on a timer (`runDue`) or on demand (`syncNow`) for the chosen providers. */
export class CalendarCoordinator {
  private readonly last = new Map<string, number>();
  private readonly results = new Map<string, ProviderResult>();
  private readonly reports = new Map<string, ReconciliationReport>();
  constructor(private readonly deps: CalendarCoordinatorDeps) {}

  /** Last result per provider, for the calendar connection screen. */
  status(userId: string): Partial<Record<CalendarProvider, ProviderResult>> {
    const out: Partial<Record<CalendarProvider, ProviderResult>> = {};
    for (const p of ["google", "apple"] as const) {
      const r = this.results.get(`${userId}:${p}`);
      if (r) out[p] = r;
    }
    return out;
  }

  /** Connection state per provider for the schedule chips (ADR 0050); no error text. */
  async connectionStatus(
    userId: string,
  ): Promise<Record<CalendarProvider, CalendarProviderStatus>> {
    const one = async (p: CalendarProvider): Promise<CalendarProviderStatus> => {
      const r = this.results.get(`${userId}:${p}`);
      return {
        connected: (await this.deps.connected?.(userId, p)) ?? false,
        lastSyncedAt: r?.at ?? null,
        lastResult: r ? (r.ok ? "ok" : "failed") : null,
      };
    };
    return { google: await one("google"), apple: await one("apple") };
  }

  /** The latest reconciliation table: web count and, per provider, what was repaired. */
  reconciliation(userId: string): ReconciliationReport | undefined {
    return this.reports.get(userId);
  }

  /** Open action items from the latest reconciliation; empty when everything is in sync. */
  actionItems(userId: string): ActionItemReport[] {
    const r = this.reports.get(userId);
    return r ? actionItemsFor(r) : [];
  }

  /**
   * The complete open set: a chosen provider without a connection, and for the connected
   * ones what the latest reconciliation left open.
   */
  async openActionItems(userId: string): Promise<ActionItemReport[]> {
    const missing: ActionItemReport[] = [];
    const { connected } = this.deps;
    if (connected) {
      for (const p of new Set(await this.deps.chosen(userId))) {
        if (!(await connected(userId, p))) missing.push(notConnectedItem(p));
      }
    }
    const refs = new Set(missing.map((i) => i.ref));
    return [...this.actionItems(userId).filter((i) => !refs.has(i.ref)), ...missing];
  }

  /** Publishing never fails a sync; the next sync sends the complete set again. */
  private async publish(userId: string): Promise<void> {
    try {
      await this.deps.publishActionItems?.(userId, await this.openActionItems(userId));
    } catch {
      // notify is unreachable; nothing is lost.
    }
  }

  /** Syncs users whose last sync is at least their interval ago (or who never synced). */
  async runDue(userIds: string[], now: Date): Promise<void> {
    for (const userId of userIds) {
      const last = this.last.get(userId);
      const interval = await this.deps.autoIntervalMinutes(userId);
      if (last !== undefined && now.getTime() - last < interval * 60_000) continue;
      await this.syncNow(userId, undefined, now);
    }
  }

  /** The "sync now" action: ignores the interval; one provider or all chosen ones. */
  async syncNow(
    userId: string,
    provider: CalendarProvider | undefined,
    now: Date,
  ): Promise<ProviderResult[]> {
    const chosen = [...new Set(await this.deps.chosen(userId))];
    if (provider && !chosen.includes(provider)) throw new Error("provider_not_chosen");
    const targets = provider ? [provider] : chosen;
    const items = selectContent(
      await this.deps.source(userId, now),
      await this.deps.content(userId),
    );
    this.last.set(userId, now.getTime());
    const out: ProviderResult[] = [];
    const prev = this.reports.get(userId);
    // Rows of providers the user no longer chose go away with their action items.
    const rows: Partial<Record<CalendarProvider, ProviderReconciliation>> = {};
    for (const name of chosen) {
      const row = prev?.providers[name];
      if (row) rows[name] = row;
    }
    for (const name of targets) {
      const target = this.deps.providers[name];
      if (!target) continue;
      const at = now.toISOString();
      let result: ProviderResult;
      try {
        const before = await target.verify?.(userId, items, now);
        await target.reconcile(userId, items, now);
        const after = await target.verify?.(userId, items, now);
        // Without a way to read the provider back, equality is unproven: a failure.
        rows[name] = before && after ? rowFrom(name, before, after) : failedRow(name);
        result = { provider: name, ok: true, at };
      } catch (e) {
        rows[name] = failedRow(name);
        result = { provider: name, ok: false, at, error: e instanceof Error ? e.message : "error" };
      }
      this.results.set(`${userId}:${name}`, result);
      out.push(result);
    }
    if (Object.keys(rows).length === 0) {
      // An empty report would read as "in sync"; show nothing instead.
      this.reports.delete(userId);
      await this.publish(userId);
      return out;
    }
    this.reports.set(userId, {
      at: now.toISOString(),
      webCount: items.length,
      providers: rows,
      inSync: Object.values(rows).every((r) => r?.inSync),
    });
    await this.publish(userId);
    return out;
  }
}
