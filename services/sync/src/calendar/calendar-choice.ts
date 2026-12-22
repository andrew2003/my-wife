import type { CalendarProvider } from "@my-wife/contracts";

/** Providers the user connected during first-time setup (a connection is a choice). */
export interface ChosenProviderStore {
  add(userId: string, provider: CalendarProvider): Promise<void>;
  /** Forgets one provider of one user (its consent was revoked). */
  remove(userId: string, provider: CalendarProvider): Promise<void>;
  list(userId: string): Promise<CalendarProvider[]>;
  /** The user disconnected it: it leaves the choice, whatever the setting says, until `add`. */
  disconnect(userId: string, provider: CalendarProvider): Promise<void>;
  disconnected(userId: string): Promise<CalendarProvider[]>;
}

export class InMemoryChosenProviders implements ChosenProviderStore {
  private readonly rows = new Map<string, Set<CalendarProvider>>();

  private readonly off = new Map<string, Set<CalendarProvider>>();

  async disconnect(userId: string, provider: CalendarProvider) {
    await this.remove(userId, provider);
    this.off.set(userId, (this.off.get(userId) ?? new Set()).add(provider));
  }

  async disconnected(userId: string) {
    return [...(this.off.get(userId) ?? [])];
  }

  async add(userId: string, provider: CalendarProvider) {
    this.off.get(userId)?.delete(provider);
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
 * connected during setup, without duplicates and without the disconnected ones.
 */
export function createChosenProviders(deps: {
  store: ChosenProviderStore;
  setting(userId: string): Promise<CalendarProvider[]>;
}): (userId: string) => Promise<CalendarProvider[]> {
  return async (userId) => {
    const off = new Set(await deps.store.disconnected(userId));
    const all = [...(await deps.setting(userId)), ...(await deps.store.list(userId))];
    return [...new Set(all)].filter((p) => !off.has(p));
  };
}
