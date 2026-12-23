/**
 * The calendar of the deployed service: the real Google and Apple mirrors, the schedule of the
 * schedule service and the user's settings from identity. The dev runner keeps its stand-ins.
 */
import type { CalendarProvider } from "@my-wife/contracts";
import { AppleCalendarProvider, type AppleCredentialStore } from "../apple/apple-calendar";
import { GoogleAuthService, type GoogleOAuthClient, type LinkStore } from "../auth/google-auth";
import { createConsentReader } from "../auth/identity-consent";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { createChosenProviders, type ChosenProviderStore } from "./calendar-choice";
import { createCalendarAccountLabel, createCalendarConnection } from "./calendar-connection";
import { CalendarCoordinator } from "./calendar-coordinator";
import type { CalendarStateStore } from "./calendar-state";
import type { EventMap } from "./calendar-sync";
import { GoogleCalendarProvider } from "./google-calendar";
import { createActionItemPublisher } from "./publish-action-items";
import { createScheduleSource, createSyncSettingsReader, weekSettingsOf } from "./schedule-source";

const TIMEOUT_MS = 15_000;

export type DeployedCalendarDeps = {
  identityUrl: string;
  scheduleUrl: string;
  notifyUrl: string;
  links: LinkStore;
  apple: AppleCredentialStore;
  chosenStore: ChosenProviderStore;
  stateStore: CalendarStateStore;
  /** One map per provider: a map is keyed by user and entity only. */
  eventMap(provider: CalendarProvider): EventMap;
  /** Absent without a Google OAuth client; Google is then not synced. */
  google?: GoogleOAuthClient;
  encryptionKey: string;
  language: "en" | "vi";
  onError?(code: string): void;
  fetch?: typeof fetch;
};

export function createDeployedCalendar(deps: DeployedCalendarDeps): {
  coordinator: CalendarCoordinator;
  /** The users the automatic sync looks at. */
  users(): Promise<string[]>;
} {
  const base: typeof fetch = deps.fetch ?? fetch;
  const send: typeof fetch = (input, init) =>
    base(input, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const settings = createSyncSettingsReader(deps.identityUrl, send);
  // Strict: a refusal drops the tokens, so an identity outage must not read as one.
  const consent = (kind: "google_sync" | "apple_calendar_sync") =>
    createConsentReader({ identityUrl: deps.identityUrl, kind, fetch: send, strict: true });
  const maskedTitle = () => (deps.language === "vi" ? vi : en)["sync.calendar.masked_title"];
  const mirror = {
    maskTitles: async (userId: string) =>
      (await deps.links.get(userId, "calendar"))?.maskTitles ?? false,
    horizonWeeks: (userId: string) => settings<number>(userId, "sync.calendar_horizon_weeks"),
    maskedTitle,
  };

  const providers: Partial<
    Record<CalendarProvider, GoogleCalendarProvider | AppleCalendarProvider>
  > = {
    apple: new AppleCalendarProvider({
      ...mirror,
      // The password goes along, so a redirect is never followed.
      fetch: (url, init) => send(url, { ...init, redirect: "manual" }),
      credentials: deps.apple,
      consent: consent("apple_calendar_sync"),
      map: deps.eventMap("apple"),
    }),
  };
  if (deps.google) {
    const auth = new GoogleAuthService({
      google: deps.google,
      store: deps.links,
      encryptionKey: deps.encryptionKey,
      hasConsent: consent("google_sync"),
    });
    providers.google = new GoogleCalendarProvider({
      ...mirror,
      links: deps.links,
      fetch: send,
      accessToken: (userId) => auth.accessToken(userId, "calendar"),
      map: deps.eventMap("google"),
    });
  }

  const coordinator = new CalendarCoordinator({
    providers,
    chosen: createChosenProviders({
      store: deps.chosenStore,
      setting: (userId) => settings<CalendarProvider[]>(userId, "sync.calendar_providers"),
    }),
    source: createScheduleSource({ scheduleUrl: deps.scheduleUrl, settings, fetch: send }),
    content: (userId) => settings(userId, "sync.calendar_content"),
    autoIntervalMinutes: (userId) => settings(userId, "sync.calendar_auto_interval_minutes"),
    debounceSeconds: (userId) => settings(userId, "sync.debounce_seconds"),
    weekSettings: (userId) => weekSettingsOf(settings, userId),
    connected: createCalendarConnection(deps),
    skipUnconnected: true,
    accountLabel: createCalendarAccountLabel(deps),
    publishActionItems: createActionItemPublisher(deps.notifyUrl, send),
    stateStore: deps.stateStore,
    onError: deps.onError,
  });

  const users = async () => {
    const res = await send(`${deps.identityUrl}/internal/users`, {
      headers: { "x-internal-service": "sync" },
    });
    if (!res.ok) throw new Error("users_unavailable");
    return ((await res.json()) as { data: { userIds: string[] } }).data.userIds;
  };

  return { coordinator, users };
}
