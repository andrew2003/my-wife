import type { CalendarProvider } from "@my-wife/contracts";
import type { ProviderResult } from "./calendar-coordinator";
import type { ReconciliationReport } from "./calendar-reconciliation";

/** What the coordinator knows about one user's calendars; it holds no credential. */
export type CalendarState = {
  lastRunAt?: string;
  /** Of what the last sync of every provider was given. */
  fingerprint?: string;
  report?: ReconciliationReport;
  compared?: ReconciliationReport;
  /** Per provider, the latest start of the entries it was last given. */
  heldUntil?: Partial<Record<CalendarProvider, string>>;
  /** Connected since the last sync that showed what the schedule holds. */
  newlyConnected?: CalendarProvider[];
  results: Partial<Record<CalendarProvider, ProviderResult>>;
};

export interface CalendarStateStore {
  load(userId: string): Promise<CalendarState | undefined>;
  save(userId: string, state: CalendarState): Promise<void>;
}

export class InMemoryCalendarStateStore implements CalendarStateStore {
  private readonly rows = new Map<string, string>();
  async load(userId: string) {
    const row = this.rows.get(userId);
    return row ? (JSON.parse(row) as CalendarState) : undefined;
  }
  async save(userId: string, state: CalendarState) {
    this.rows.set(userId, JSON.stringify(state));
  }
}
