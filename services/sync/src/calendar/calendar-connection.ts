import { SETTINGS, type CalendarProvider } from "@my-wife/contracts";
import type { AppleCredentialStore } from "../apple/apple-calendar";
import type { LinkStore, SyncLinkState } from "../auth/google-auth";
import { decryptToken } from "../auth/token-crypto";
import {
  CalendarCoordinator,
  type CalendarCoordinatorDeps,
  type CalendarContent,
} from "./calendar-coordinator";
import { createChosenProviders, type ChosenProviderStore } from "./calendar-choice";
import type { ProviderCalendar } from "./calendar-providers";
import { OfflineCalendarProvider } from "./offline-calendar-provider";
import {
  createScheduleSource,
  createSyncSettingsReader,
  weekSettingsOf,
  type ServiceUrl,
} from "./schedule-source";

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

/**
 * The `accountLabel` port: the Apple ID, and the address of the linked Google account. A Google
 * link without a stored address falls back to `googleAccount`, which only the demo passes.
 */
export function createCalendarAccountLabel(deps: {
  links?: LinkStore;
  encryptionKey?: string;
  apple?: AppleCredentialStore;
  googleAccount?: string;
}): (userId: string, provider: CalendarProvider) => Promise<string | null> {
  const googleEmail = async (userId: string) => {
    const sealed = (await deps.links?.get(userId, "calendar"))?.accountEmailEnc;
    if (!sealed || !deps.encryptionKey) return null;
    try {
      return decryptToken(sealed, deps.encryptionKey);
    } catch {
      return null;
    }
  };
  return async (userId, provider) =>
    provider === "apple"
      ? ((await deps.apple?.load(userId))?.appleId ?? null)
      : ((await googleEmail(userId)) ?? deps.googleAccount ?? null);
}

const DEFAULT_CONTENT = SETTINGS["sync.calendar_content"].default as CalendarContent;

/**
 * The demo user wants both calendars but Apple is never connected, which raises the
 * "not connected" action item of the Dashboard artboard.
 */
const DEMO_CHOSEN: CalendarProvider[] = ["google", "apple"];

/** The sync settings of the demo user, for its settings store: reminders before blocks are off. */
export const DEMO_CALENDAR_SETTINGS = {
  "sync.calendar_providers": DEMO_CHOSEN,
  "sync.calendar_content": { blocks: true, routines: true, reminder_minutes: 0 },
} as const;

/**
 * A coordinator for the development runner and the demo, over offline calendars that remember
 * their events. With `services` the schedule comes from the schedule service and every setting
 * from identity. Without them there is no schedule, the registry defaults apply and the choice is
 * `chosen` (default: both); pass `providers: {}` and `chosen: []` for a runner where nothing
 * syncs. It starts no timer.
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
  services?: { identityUrl: ServiceUrl; scheduleUrl: ServiceUrl; fetch?: typeof fetch };
  /** The made-up account a connected Google calendar shows. */
  googleAccount?: string;
  /** Opens the stored address of a real Google sign-in. */
  encryptionKey?: string;
}): CalendarCoordinator {
  const send = deps.services?.fetch ?? fetch;
  const settings = deps.services && createSyncSettingsReader(deps.services.identityUrl, send);
  const saved =
    deps.chosen ??
    (settings
      ? (userId: string) => settings<CalendarProvider[]>(userId, "sync.calendar_providers")
      : DEMO_CHOSEN);
  const setting = typeof saved === "function" ? saved : async () => saved;
  const offline: Partial<Record<CalendarProvider, ProviderCalendar>> = {
    google: new OfflineCalendarProvider(),
    ...(settings ? { apple: new OfflineCalendarProvider() } : {}),
  };
  return new CalendarCoordinator({
    providers: deps.providers ?? offline,
    chosen: deps.chosenStore
      ? createChosenProviders({ store: deps.chosenStore, setting })
      : setting,
    source:
      deps.services && settings
        ? createScheduleSource({
            scheduleUrl: deps.services.scheduleUrl,
            settings,
            fetch: send,
          })
        : async () => [],
    content: settings
      ? (userId) => settings(userId, "sync.calendar_content")
      : async () => DEFAULT_CONTENT,
    autoIntervalMinutes: settings
      ? (userId) => settings(userId, "sync.calendar_auto_interval_minutes")
      : async () => SETTINGS["sync.calendar_auto_interval_minutes"].default,
    ...(settings
      ? {
          weekSettings: (userId: string) => weekSettingsOf(settings, userId),
          debounceSeconds: (userId: string) => settings<number>(userId, "sync.debounce_seconds"),
          skipUnconnected: true,
        }
      : {}),
    connected: createCalendarConnection(deps),
    accountLabel: createCalendarAccountLabel(deps),
    publishActionItems: deps.publishActionItems,
  });
}

const DEMO_SYNC_AGE_MINUTES = 34;

/**
 * Demo state: Google connected (a ready link without token material) and one sync
 * `DEMO_SYNC_AGE_MINUTES` before `now`. It syncs twice: the first fills the empty offline
 * calendar, the second leaves a table with nothing to repair.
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
  for (let run = 0; run < 2; run += 1) {
    await deps.coordinator.syncNow(deps.userId, "google", syncedAt);
  }
}
