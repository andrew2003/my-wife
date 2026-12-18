import type { CalendarProvider } from "@my-wife/contracts";

/** Providers the user connected during first-time setup (a connection is a choice). */
export interface ChosenProviderStore {
  add(userId: string, provider: CalendarProvider): Promise<void>;
  /** Forgets one provider of one user (its consent was revoked). */
  remove(userId: string, provider: CalendarProvider): Promise<void>;
  list(userId: string): Promise<CalendarProvider[]>;
}

export class InMemoryChosenProviders implements ChosenProviderStore {
  private readonly rows = new Map<string, Set<CalendarProvider>>();

  async add(userId: string, provider: CalendarProvider) {
    const set = this.rows.get(userId) ?? new Set<CalendarProvider>();
    set.add(provider);
    this.rows.set(userId, set);
  }

  async remove(userId: string, provider: CalendarProvider) {
    this.rows.get(userId)?.delete(provider);
  }

  async list(userId: string) {
    return [...(this.rows.get(userId) ?? [])];
  }
}

/**
 * The user's effective `sync.calendar_providers`: the saved setting plus every calendar
 * connected during setup, without duplicates.
 */
export function createChosenProviders(deps: {
  store: ChosenProviderStore;
  setting(userId: string): Promise<CalendarProvider[]>;
}): (userId: string) => Promise<CalendarProvider[]> {
  return async (userId) => [
    ...new Set([...(await deps.setting(userId)), ...(await deps.store.list(userId))]),
  ];
}
