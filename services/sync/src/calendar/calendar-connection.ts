import { SETTINGS, type CalendarProvider } from "@my-wife/contracts";
import type { AppleCredentialStore } from "../apple/apple-calendar";
import type { LinkStore, SyncLinkState } from "../auth/google-auth";
import {
  CalendarCoordinator,
  type CalendarCoordinatorDeps,
  type CalendarContent,
} from "./calendar-coordinator";
import { createChosenProviders, type ChosenProviderStore } from "./calendar-choice";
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

/** The `accountLabel` port: the Apple ID. Google gives none with the scopes asked (ADR 0132). */
export function createCalendarAccountLabel(deps: {
  apple?: AppleCredentialStore;
}): (userId: string, provider: CalendarProvider) => Promise<string | null> {
  return async (userId, provider) =>
    provider === "apple" ? ((await deps.apple?.load(userId))?.appleId ?? null) : null;
}

const DEFAULT_CONTENT = SETTINGS["sync.calendar_content"].default as CalendarContent;

/** Accepts every write and keeps nothing: the demo has no network. */
const OFFLINE: ProviderCalendar = {
  upsert: async () => {},
  remove: async () => {},
  reconcile: async () => {},
  // Nothing is scheduled here, so the offline calendar holds what the web holds; without this
  // a demo sync would read as failed and raise an action item.
  verify: async (_userId, items) => ({
    providerCount: items.length,
    events: items,
    missing: [],
    extra: [],
    different: [],
  }),
};

/**
 * The demo user wants both calendars but Apple is never connected, which raises the
 * "not connected" action item of the Dashboard artboard.
 */
const DEMO_CHOSEN: CalendarProvider[] = ["google", "apple"];

/**
 * A coordinator for the development runner and the demo. Content and interval come from the
 * registry defaults. Defaults to the offline Google provider and the demo choice (both); pass
 * `providers: {}` and `chosen: []` for a runner where nothing syncs.
 */
export function createDemoCalendar(deps: {
  links: LinkStore;
  apple?: AppleCredentialStore;
  providers?: CalendarCoordinatorDeps["providers"];
  /** The saved `sync.calendar_providers`; a fixed list or a per-user read. */
  chosen?: CalendarProvider[] | ((userId: string) => Promise<CalendarProvider[]>);
  /** Calendars connected in setup; shared with `createApp` so a connection joins the choice. */
  chosenStore?: ChosenProviderStore;
  publishActionItems?: CalendarCoordinatorDeps["publishActionItems"];
}): CalendarCoordinator {
  const saved = deps.chosen ?? DEMO_CHOSEN;
  const setting = typeof saved === "function" ? saved : async () => saved;
  return new CalendarCoordinator({
    providers: deps.providers ?? { google: OFFLINE },
    chosen: deps.chosenStore
      ? createChosenProviders({ store: deps.chosenStore, setting })
      : setting,
    source: async () => [],
    content: async () => DEFAULT_CONTENT,
    autoIntervalMinutes: async () => SETTINGS["sync.calendar_auto_interval_minutes"].default,
    connected: createCalendarConnection(deps),
    accountLabel: createCalendarAccountLabel(deps),
    publishActionItems: deps.publishActionItems,
  });
}

const DEMO_SYNC_AGE_MINUTES = 34;

/**
 * Demo state: Google connected (a ready link without token material) and one sync
 * `DEMO_SYNC_AGE_MINUTES` before `now`.
 * Apple stays not connected. Idempotent. `now` is a parameter so the demo clock can be pinned.
 */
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
