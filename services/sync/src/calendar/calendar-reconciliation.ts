import type { ActionItemReport, CalendarProvider } from "@my-wife/contracts";

/** An event as a provider holds it, keyed by the stable entity id. */
export type ProviderEvent = {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  reminderMinutes?: number;
};

/** Entity ids that differ between the web and one provider. */
export type EventDifferences = { missing: string[]; extra: string[]; different: string[] };

/** What a provider found when it compared its events with the web's. */
export type ProviderVerification = EventDifferences & {
  providerCount: number;
  /** The events read, keyed by entity id; without them there are no counts per kind. */
  events?: HeldEvent[];
};

export type HeldEvent = Pick<ProviderEvent, "id" | "startsAt" | "reminderMinutes">;

/** Whether two events show the same title, times and reminder. */
export const sameEvent = (a: ProviderEvent, b: ProviderEvent) =>
  a.title === b.title &&
  Date.parse(a.startsAt) === Date.parse(b.startsAt) &&
  Date.parse(a.endsAt) === Date.parse(b.endsAt) &&
  (a.reminderMinutes ?? 0) === (b.reminderMinutes ?? 0);

/** Compares what the web expects with what a provider holds. Pure; providers use it in `verify`. */
export function diffEvents(expected: ProviderEvent[], actual: ProviderEvent[]): EventDifferences {
  const have = new Map(actual.map((e) => [e.id, e]));
  const want = new Map(expected.map((e) => [e.id, e]));
  return {
    missing: expected.filter((e) => !have.has(e.id)).map((e) => e.id),
    extra: actual.filter((e) => !want.has(e.id)).map((e) => e.id),
    different: expected
      .filter((e) => have.has(e.id) && !sameEvent(e, have.get(e.id)!))
      .map((e) => e.id),
  };
}

const count = (d: EventDifferences) => d.missing.length + d.extra.length + d.different.length;

/** One row of the reconciliation table. */
export type ProviderReconciliation = {
  provider: CalendarProvider;
  /** The provider could not be synced or read; nothing can be claimed about it. */
  failed: boolean;
  providerCount: number;
  /** Differences found before the repair, with what was repaired. */
  differences: EventDifferences;
  repaired: number;
  /** Differences still there after the repair. */
  remaining: number;
  inSync: boolean;
  /** What the provider holds now, and the ids still differing; absent when it was not read. */
  held?: HeldEvent[];
  open?: string[];
};

export type ReconciliationReport = {
  at: string;
  webCount: number;
  providers: Partial<Record<CalendarProvider, ProviderReconciliation>>;
  /** True only when every synced provider holds exactly the web's events. */
  inSync: boolean;
  /** The web events compared, the kind of every scheduled id, and the reminder switch. */
  items: ProviderEvent[];
  kinds: Record<string, "block" | "routine">;
  reminders: boolean;
};

const NONE: EventDifferences = { missing: [], extra: [], different: [] };

export const failedRow = (provider: CalendarProvider): ProviderReconciliation => ({
  provider,
  failed: true,
  providerCount: 0,
  differences: NONE,
  repaired: 0,
  remaining: 0,
  inSync: false,
});

export const rowFrom = (
  provider: CalendarProvider,
  before: ProviderVerification,
  after: ProviderVerification,
): ProviderReconciliation => ({
  provider,
  failed: false,
  providerCount: after.providerCount,
  differences: { missing: before.missing, extra: before.extra, different: before.different },
  repaired: count(before),
  remaining: count(after),
  inSync: count(after) === 0,
  ...(after.events
    ? { held: after.events, open: [...after.missing, ...after.extra, ...after.different] }
    : {}),
});

/** The row of a compare-only run: everything found is still open. */
export const comparedRow = (
  provider: CalendarProvider,
  found: ProviderVerification,
): ProviderReconciliation => ({ ...rowFrom(provider, found, found), repaired: 0 });

/** Brand names, not translatable; they fill the titles of the calendar action items. */
const PROVIDER_NAMES: Record<CalendarProvider, string> = { google: "Google", apple: "Apple" };

/**
 * The action items for a report (spec: a failure is never silent). A failed provider and
 * a provider still differing after the repair each give one item; the item exists only
 * while the condition holds. Titles are locale keys; no error text is carried.
 */
export function actionItemsFor(report: ReconciliationReport): ActionItemReport[] {
  return Object.values(report.providers).flatMap((row): ActionItemReport[] => {
    if (!row || row.inSync) return [];
    return [
      {
        kind: "channel_unhealthy",
        ownerService: "sync",
        ref: `calendar:${row.provider}`,
        title: row.failed
          ? {
              key: "sync.calendar.action.failed",
              params: { provider: PROVIDER_NAMES[row.provider] },
            }
          : {
              key: "sync.calendar.action.mismatch",
              params: { provider: PROVIDER_NAMES[row.provider], count: row.remaining },
            },
        dueAt: null,
        link: "/schedule/calendar",
      },
    ];
  });
}

export function notConnectedItem(provider: CalendarProvider): ActionItemReport {
  return {
    kind: "calendar_not_connected",
    ownerService: "sync",
    ref: `calendar:${provider}`,
    title: {
      key: "sync.calendar.action.not_connected",
      params: { provider: PROVIDER_NAMES[provider] },
    },
    dueAt: null,
    link: "/schedule/calendar",
  };
}
