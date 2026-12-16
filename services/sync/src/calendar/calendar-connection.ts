import { SETTINGS, type CalendarProvider } from "@my-wife/contracts";
import type { AppleCredentialStore } from "../apple/apple-calendar";
import type { LinkStore, SyncLinkState } from "../auth/google-auth";
import {
  CalendarCoordinator,
  type CalendarCoordinatorDeps,
  type CalendarContent,
} from "./calendar-coordinator";
import type { ProviderCalendar } from "./calendar-providers";

/** Link states in which Google can write to the calendar. */
const USABLE: SyncLinkState[] = ["ready", "syncing"];

/**
 * The `connected` port of the coordinator, read from the stores that hold the real state:
 * the Google calendar link and the Apple credentials. Never reads or returns secrets.
 */
export function createCalendarConnection(deps: {
  links: LinkStore;
  apple?: AppleCredentialStore;
}): (userId: string, provider: CalendarProvider) => Promise<boolean> {
  return async (userId, provider) => {
    if (provider === "google") {
      const link = await deps.links.get(userId, "calendar");
      return !!link && USABLE.includes(link.state);
    }
    return (await deps.apple?.load(userId)) != null;
  };
}

const DEFAULT_CONTENT = SETTINGS["sync.calendar_content"].default as CalendarContent;

/** Accepts every write and keeps nothing: the demo has no network. */
const OFFLINE: ProviderCalendar = {
  upsert: async () => {},
  remove: async () => {},
  reconcile: async () => {},
};

/** The demo user has chosen Google only; Apple is never connected in the demo. */
const DEMO_CHOSEN: CalendarProvider[] = ["google"];

/**
 * A coordinator for the development runner and the demo. Content and interval come from the
 * registry defaults. Defaults to the offline Google provider and the demo choice (Google); pass
 * `providers: {}` and `chosen: []` for a runner where nothing syncs.
 */
export function createDemoCalendar(deps: {
  links: LinkStore;
  apple?: AppleCredentialStore;
  providers?: CalendarCoordinatorDeps["providers"];
  chosen?: CalendarProvider[];
}): CalendarCoordinator {
  return new CalendarCoordinator({
    providers: deps.providers ?? { google: OFFLINE },
    chosen: async () => deps.chosen ?? DEMO_CHOSEN,
    source: async () => [],
    content: async () => DEFAULT_CONTENT,
    autoIntervalMinutes: async () => SETTINGS["sync.calendar_auto_interval_minutes"].default,
    connected: createCalendarConnection(deps),
  });
}

/**
 * Demo state: Google connected (a ready link without token material) and one sync
 * `DEMO_SYNC_AGE_MINUTES` before `now`.
 * Apple stays not connected. Idempotent. `now` is a parameter so the demo clock can be pinned.
 */
const DEMO_SYNC_AGE_MINUTES = 34;

export async function seedDemoCalendar(deps: {
  links: LinkStore;
  coordinator: CalendarCoordinator;
  userId: string;
  now: Date;
}): Promise<void> {
  const syncedAt = new Date(deps.now.getTime() - DEMO_SYNC_AGE_MINUTES * 60_000);
  await deps.links.put({
    userId: deps.userId,
    target: "calendar",
    state: "ready",
    pendingState: null,
    refreshTokenEnc: null,
    lastSyncedAt: syncedAt.toISOString(),
    maskTitles: false,
  });
  await deps.coordinator.syncNow(deps.userId, "google", syncedAt);
}
