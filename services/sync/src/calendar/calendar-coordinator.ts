import type {
  ActionItemReport,
  CalendarProvider,
  CalendarProviderStatus,
  CalendarReconciliation,
  Weekday,
} from "@my-wife/contracts";
import { SETTINGS } from "@my-wife/contracts";
import { createHash } from "node:crypto";
import type { CalendarState, CalendarStateStore } from "./calendar-state";
import { kindWeek, weekOf, type WeekSettings } from "./calendar-week";
import {
  actionItemsFor,
  comparedRow,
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
  /**
   * Leaves a provider without a connection out of syncs and of the table, so a listed calendar
   * nobody connected is not a failed one (and no offline calendar accepts writes for it).
   */
  skipUnconnected?: boolean;
  /** Which account is connected, for the screen; never a secret. */
  accountLabel?(userId: string, provider: CalendarProvider): Promise<string | null>;
  /** The user's `calendar.time_zone` and `calendar.week_start_day`; default: registry defaults. */
  weekSettings?(userId: string): Promise<WeekSettings>;
  /** Receives the complete open set after every sync, to hand it to `notify`. */
  publishActionItems?(userId: string, items: ActionItemReport[]): Promise<void>;
  /** Keeps results and the last run across restarts; default: memory only. */
  stateStore?: CalendarStateStore;
  /** The `sync.debounce_seconds` that applies to the user; default: the registry default. */
  debounceSeconds?(userId: string): Promise<number>;
  /** Receives a code-like message when the automatic sync of one user fails. */
  onError?(message: string): void;
};

/** Applies the one content setting to the schedule; the result is the same for every provider. */
export function selectContent(source: CalendarSource[], content: CalendarContent): CalendarItem[] {
  return source
    .filter((s) => (s.kind === "block" ? content.blocks : content.routines))
    .map(({ kind, ...item }) => ({
      ...item,
      ...(kind === "block" && content.reminder_minutes > 0
        ? { reminderMinutes: content.reminder_minutes }
        : {}),
    }));
}

/** Runs calendar syncs on a timer (`runDue`) or on demand (`syncNow`) for the chosen providers. */
export class CalendarCoordinator {
  private readonly last = new Map<string, number>();
  private readonly results = new Map<string, ProviderResult>();
  private readonly reports = new Map<string, ReconciliationReport>();
  /** A compare-only result, shown until the next sync; it raises no action item. */
  private readonly compared = new Map<string, ReconciliationReport>();
  /** What the last sync of every chosen provider was given; a difference is a change. */
  private readonly synced = new Map<string, string>();
  private readonly pending = new Map<string, { fingerprint: string; since: number }>();
  private readonly heldUntil = new Map<string, string>();
  /** `user:provider` keys of connections whose first sync is still protected. */
  private readonly newlyConnected = new Set<string>();
  private readonly loaded = new Map<string, Promise<void>>();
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
    await this.load(userId);
    const one = async (p: CalendarProvider): Promise<CalendarProviderStatus> => {
      const r = this.results.get(`${userId}:${p}`);
      const connected = (await this.deps.connected?.(userId, p)) ?? false;
      return {
        connected,
        accountLabel: connected ? ((await this.deps.accountLabel?.(userId, p)) ?? null) : null,
        lastSyncedAt: r?.at ?? null,
        lastResult: r ? (r.ok ? "ok" : "failed") : null,
      };
    };
    return { google: await one("google"), apple: await one("apple") };
  }

  /**
   * The last sync plus `sync.calendar_auto_interval_minutes`, not clamped to now; null before the
   * first sync or with no chosen calendar connected.
   */
  async nextAutoSyncAt(userId: string): Promise<string | null> {
    await this.load(userId);
    const last = this.last.get(userId);
    if (last === undefined) return null;
    for (const p of await this.deps.chosen(userId)) {
      if (await this.deps.connected?.(userId, p)) {
        const interval = await this.deps.autoIntervalMinutes(userId);
        return new Date(last + interval * 60_000).toISOString();
      }
    }
    return null;
  }

  /** The latest table, from a sync or a compare. */
  reconciliation(userId: string): ReconciliationReport | undefined {
    return this.compared.get(userId) ?? this.reports.get(userId);
  }

  /**
   * A calendar was just connected, perhaps one that still holds the entries of an earlier
   * connection: the sync that follows is started by the web, not by a user who saw it.
   */
  async connectedNow(userId: string, provider: CalendarProvider): Promise<void> {
    await this.load(userId);
    this.newlyConnected.add(`${userId}:${provider}`);
    await this.save(userId);
  }

  /** Drops what is known about a disconnected provider and hands the new set to `notify`. */
  async forget(userId: string, provider: CalendarProvider): Promise<void> {
    await this.load(userId);
    this.results.delete(`${userId}:${provider}`);
    this.newlyConnected.delete(`${userId}:${provider}`);
    for (const map of [this.reports, this.compared]) {
      const report = map.get(userId);
      if (!report) continue;
      const providers = { ...report.providers };
      delete providers[provider];
      if (Object.keys(providers).length === 0) map.delete(userId);
      else {
        const inSync = Object.values(providers).every((r) => r?.inSync);
        map.set(userId, { ...report, providers, inSync });
      }
    }
    await this.save(userId);
    await this.publish(userId);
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
    await this.load(userId);
    const missing: ActionItemReport[] = [];
    const { connected } = this.deps;
    const chosen = new Set(await this.deps.chosen(userId));
    if (connected) {
      for (const p of chosen) {
        if (!(await connected(userId, p))) missing.push(notConnectedItem(p));
      }
    }
    const refs = new Set(missing.map((i) => i.ref));
    const wanted = new Set([...chosen].map((p) => `calendar:${p}`));
    const open = this.actionItems(userId).filter((i) => wanted.has(i.ref) && !refs.has(i.ref));
    return [...open, ...missing];
  }

  /** A chosen, connected provider that no sync has looked at since this process started. */
  private async hasUnchecked(userId: string): Promise<boolean> {
    const rows = this.reports.get(userId)?.providers;
    for (const p of await this.deps.chosen(userId)) {
      if (!this.deps.providers[p] || rows?.[p]) continue;
      if (await this.deps.connected?.(userId, p)) return true;
    }
    return false;
  }

  /** Publishing never fails a sync; the next sync sends the complete set again. */
  private async publish(userId: string): Promise<void> {
    try {
      // A set without an unchecked provider would make notify close its problem and open it
      // again at the next sync, with a second message.
      if (await this.hasUnchecked(userId)) return;
      await this.deps.publishActionItems?.(userId, await this.openActionItems(userId));
    } catch {
      // notify is unreachable; nothing is lost.
    }
  }

  /** Syncs users whose last sync is at least their interval ago (or who never synced). */
  async runDue(userIds: string[], now: Date): Promise<void> {
    await this.eachUser(userIds, async (userId) => {
      // Nothing chosen and nothing to clear: the schedule is not even read.
      const nothing = !this.reports.has(userId) && (await this.deps.chosen(userId)).length === 0;
      if (nothing) return;
      const last = this.last.get(userId);
      const interval = await this.deps.autoIntervalMinutes(userId);
      if (last !== undefined && now.getTime() - last < interval * 60_000) return;
      await this.sync(userId, undefined, now, true);
    });
  }

  /**
   * The sync after a schedule change: what a sync would push is compared with what the last one
   * was given, and a difference that stayed the same for `sync.debounce_seconds` is synced. It
   * sees every kind of change (blocks, days off, content setting, a new connection).
   */
  async runChanged(userIds: string[], now: Date): Promise<void> {
    await this.eachUser(userIds, async (userId) => {
      const before = this.synced.get(userId);
      if (before === undefined) return;
      const connected = await this.connectedProviders(userId);
      if (connected.length === 0) return;
      const { items } = await this.schedule(userId, now);
      const current = fingerprint(connected, items);
      if (current === before) return void this.pending.delete(userId);
      const waiting = this.pending.get(userId);
      if (waiting?.fingerprint !== current) {
        this.pending.set(userId, { fingerprint: current, since: now.getTime() });
        return;
      }
      const quiet =
        (await this.deps.debounceSeconds?.(userId)) ?? SETTINGS["sync.debounce_seconds"].default;
      if (now.getTime() - waiting.since < quiet * 1000) return;
      await this.sync(userId, undefined, now, true);
    });
  }

  /** One user's failure never holds up the others. */
  private async eachUser(userIds: string[], run: (userId: string) => Promise<void>) {
    for (const userId of userIds) {
      try {
        await this.load(userId);
        await run(userId);
      } catch (e) {
        this.deps.onError?.(errorCode(e));
      }
    }
  }

  /** The provider to read and write, or undefined when it is left out. */
  private async target(userId: string, name: CalendarProvider) {
    const found = this.deps.providers[name];
    if (!found || !this.deps.skipUnconnected) return found;
    return (await this.deps.connected?.(userId, name)) ? found : undefined;
  }

  private async connectedProviders(userId: string): Promise<CalendarProvider[]> {
    const out: CalendarProvider[] = [];
    for (const p of new Set(await this.deps.chosen(userId))) {
      if (!this.deps.providers[p]) continue;
      if (!this.deps.connected || (await this.deps.connected(userId, p))) out.push(p);
    }
    return out.sort();
  }

  /** Reads the stored state once per process, before anything is judged or overwritten. */
  private load(userId: string): Promise<void> {
    let loading = this.loaded.get(userId);
    if (!loading) {
      loading = this.restore(userId);
      this.loaded.set(userId, loading);
      // A failed read is tried again next time.
      loading.catch(() => this.loaded.delete(userId));
    }
    return loading;
  }

  private async restore(userId: string): Promise<void> {
    const state = await this.deps.stateStore?.load(userId);
    if (!state) return;
    if (state.lastRunAt) this.last.set(userId, Date.parse(state.lastRunAt));
    if (state.fingerprint) this.synced.set(userId, state.fingerprint);
    if (state.report) this.reports.set(userId, state.report);
    if (state.compared) this.compared.set(userId, state.compared);
    for (const [name, until] of Object.entries(state.heldUntil ?? {})) {
      this.heldUntil.set(`${userId}:${name}`, until);
    }
    for (const name of state.newlyConnected ?? []) {
      this.newlyConnected.add(`${userId}:${name}`);
    }
    for (const r of Object.values(state.results)) {
      if (r) this.results.set(`${userId}:${r.provider}`, r);
    }
  }

  private async save(userId: string): Promise<void> {
    if (!this.deps.stateStore) return;
    const last = this.last.get(userId);
    const results: CalendarState["results"] = {};
    for (const [name, r] of Object.entries(this.status(userId))) {
      // Provider error text is not stored.
      results[name as CalendarProvider] = { provider: r.provider, ok: r.ok, at: r.at };
    }
    const heldUntil: CalendarState["heldUntil"] = {};
    for (const name of ["google", "apple"] as const) {
      const until = this.heldUntil.get(`${userId}:${name}`);
      if (until) heldUntil[name] = until;
    }
    const newlyConnected = (["google", "apple"] as const).filter((p) =>
      this.newlyConnected.has(`${userId}:${p}`),
    );
    try {
      await this.deps.stateStore.save(userId, {
        ...(last === undefined ? {} : { lastRunAt: new Date(last).toISOString() }),
        fingerprint: this.synced.get(userId),
        report: untitled(this.reports.get(userId)),
        compared: untitled(this.compared.get(userId)),
        heldUntil,
        newlyConnected,
        results,
      });
    } catch (e) {
      this.deps.onError?.(errorCode(e));
    }
  }

  /**
   * Ignores the interval. Naming a provider is the "sync now" button of its card; without one
   * (the web after a switch of the content) every chosen provider is synced as `automatic`.
   */
  async syncNow(
    userId: string,
    provider: CalendarProvider | undefined,
    now: Date,
  ): Promise<ProviderResult[]> {
    return this.sync(userId, provider, now, provider === undefined);
  }

  /**
   * An `automatic` sync never empties a calendar that still holds upcoming entries because the
   * schedule answered with nothing (it may have lost its rows); only "sync now" for that provider
   * does, and not as its first sync after connecting.
   */
  private async sync(
    userId: string,
    provider: CalendarProvider | undefined,
    now: Date,
    automatic: boolean,
  ): Promise<ProviderResult[]> {
    await this.load(userId);
    const chosen = [...new Set(await this.deps.chosen(userId))];
    if (provider && !chosen.includes(provider)) throw new Error("provider_not_chosen");
    const targets = provider ? [provider] : chosen;
    const { source, content, items } =
      chosen.length > 0 ? await this.schedule(userId, now) : NOTHING;
    if (!provider) {
      this.synced.set(userId, fingerprint(await this.connectedProviders(userId), items));
      this.pending.delete(userId);
    }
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
      const target = await this.target(userId, name);
      if (!target) {
        delete rows[name];
        continue;
      }
      const at = now.toISOString();
      const key = `${userId}:${name}`;
      const held = this.heldUntil.get(key);
      let result: ProviderResult;
      const guarded = automatic || this.newlyConnected.has(key);
      if (guarded && source.length === 0 && held && Date.parse(held) > now.getTime()) {
        // A named sync has now shown the user the failure; the next one is their decision.
        if (!automatic) this.newlyConnected.delete(key);
        this.deps.onError?.("schedule_empty");
        rows[name] = failedRow(name);
        result = { provider: name, ok: false, at, error: "schedule_empty" };
        this.results.set(key, result);
        out.push(result);
        continue;
      }
      const latest = latestStart(items);
      // Also covers a write that fails half way through.
      if (latest && (!held || latest > held)) this.heldUntil.set(key, latest);
      try {
        const before = await target.verify?.(userId, items, now);
        await target.reconcile(userId, items, now);
        const after = await target.verify?.(userId, items, now);
        // Without a way to read the provider back, equality is unproven: a failure.
        rows[name] = before && after ? rowFrom(name, before, after) : failedRow(name);
        result = { provider: name, ok: true, at };
        this.newlyConnected.delete(key);
        if (latest) this.heldUntil.set(key, latest);
        else this.heldUntil.delete(key);
      } catch (e) {
        rows[name] = failedRow(name);
        result = { provider: name, ok: false, at, error: errorCode(e) };
      }
      this.results.set(`${userId}:${name}`, result);
      out.push(result);
    }
    this.compared.delete(userId);
    // The others' last results belong to the web as it was then: read them again for the table.
    if (provider) {
      const table = { ...rows };
      const problem = rows[provider]?.inSync === false;
      for (const name of chosen) {
        if (name === provider || !(await this.target(userId, name))) continue;
        const read = await this.readRow(userId, name, items, now);
        table[name] = read;
        // The set is published only when it covers every connected provider, so a problem found
        // before the others were synced takes their state from this read.
        if (problem && !rows[name] && (await this.deps.connected?.(userId, name))) {
          rows[name] = read;
        }
      }
      this.compared.set(userId, report(now, items, table, source, content));
    }
    // An empty report would read as "in sync"; show nothing instead.
    if (Object.keys(rows).length === 0) this.reports.delete(userId);
    else this.reports.set(userId, report(now, items, rows, source, content));
    await this.save(userId);
    await this.publish(userId);
    return out;
  }

  /** Compare only: reads every chosen provider; writes nothing and raises no action item. */
  async compare(userId: string, now: Date): Promise<ReconciliationReport | undefined> {
    await this.load(userId);
    const { source, content, items } = await this.schedule(userId, now);
    const rows: Partial<Record<CalendarProvider, ProviderReconciliation>> = {};
    for (const name of new Set(await this.deps.chosen(userId))) {
      if (await this.target(userId, name)) {
        rows[name] = await this.readRow(userId, name, items, now);
      }
    }
    if (Object.keys(rows).length === 0) return undefined;
    const result = report(now, items, rows, source, content);
    this.compared.set(userId, result);
    await this.save(userId);
    return result;
  }

  /** One provider's row from reading alone. */
  private async readRow(
    userId: string,
    name: CalendarProvider,
    items: CalendarItem[],
    now: Date,
  ): Promise<ProviderReconciliation> {
    try {
      const target = this.deps.providers[name];
      const found = await target?.verify?.(userId, items, now, { readOnly: true });
      return found ? comparedRow(name, found) : failedRow(name);
    } catch {
      return failedRow(name);
    }
  }

  private async schedule(userId: string, now: Date) {
    const source = await this.deps.source(userId, now);
    const content = await this.deps.content(userId);
    return { source, content, items: selectContent(source, content) };
  }

  /** The table as the screen reads it: counts only, this week per kind (ADR 0132). */
  async view(userId: string): Promise<CalendarReconciliation | null> {
    await this.load(userId);
    const found = this.reconciliation(userId);
    if (!found) return null;
    const settings = (await this.deps.weekSettings?.(userId)) ?? DEFAULT_WEEK;
    const week = weekOf(new Date(found.at), settings);
    const providers: CalendarReconciliation["providers"] = {};
    // A sync that was running during a disconnect may still have left a row behind.
    const chosen = await this.deps.chosen(userId);
    for (const name of ["google", "apple"] as const) {
      const row = chosen.includes(name) ? found.providers[name] : undefined;
      if (!row) continue;
      providers[name] = {
        failed: row.failed,
        week: row.held ? kindWeek(found, row, week) : null,
        missing: row.differences.missing.length,
        extra: row.differences.extra.length,
        different: row.differences.different.length,
        repaired: row.repaired,
        remaining: row.remaining,
        inSync: row.inSync,
      };
    }
    const shown = Object.values(providers);
    if (shown.length === 0) return null;
    return {
      at: found.at,
      week: { firstDay: week.firstDay, lastDay: week.lastDay },
      web: kindWeek(found, undefined, week),
      providers,
      inSync: shown.every((r) => r.inSync),
    };
  }
}

const NOTHING = {
  source: [] as CalendarSource[],
  content: SETTINGS["sync.calendar_content"].default as CalendarContent,
  items: [] as CalendarItem[],
};

const latestStart = (items: CalendarItem[]) =>
  items.length === 0
    ? undefined
    : new Date(Math.max(...items.map((i) => Date.parse(i.startsAt)))).toISOString();

/** The table reads ids and times only, so no title is stored with it. */
const untitled = (r: ReconciliationReport | undefined) =>
  r && { ...r, items: r.items.map((i) => ({ ...i, title: "" })) };

/** The connected providers and what they are to hold; titles are only kept as part of a hash. */
const fingerprint = (providers: CalendarProvider[], items: CalendarItem[]) =>
  createHash("sha256")
    .update(JSON.stringify([providers, [...items].sort((a, b) => a.id.localeCompare(b.id))]))
    .digest("hex");

/** A code-like message, else the error's class: never provider text in a log. */
const errorCode = (e: unknown) =>
  e instanceof Error && /^[a-z][a-z0-9_.]{0,60}$/.test(e.message)
    ? e.message
    : e instanceof Error
      ? e.name
      : "unknown";

const DEFAULT_WEEK: WeekSettings = {
  timeZone: SETTINGS["calendar.time_zone"].default,
  weekStartDay: SETTINGS["calendar.week_start_day"].default as Weekday,
};

function report(
  now: Date,
  items: CalendarItem[],
  rows: Partial<Record<CalendarProvider, ProviderReconciliation>>,
  source: CalendarSource[],
  content: CalendarContent,
): ReconciliationReport {
  return {
    at: now.toISOString(),
    webCount: items.length,
    providers: rows,
    inSync: Object.values(rows).every((r) => r?.inSync),
    items,
    kinds: Object.fromEntries(source.map((s) => [s.id, s.kind])),
    reminders: content.reminder_minutes > 0,
  };
}
