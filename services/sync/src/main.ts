import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, createDb } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME, sheetLabels } from "./app";
import {
  createDrizzleAppleCredentialStore,
  createDrizzleCalendarStateStore,
  createDrizzleChosenProviders,
  createDrizzleEventMap,
  createDrizzleLinkStore,
} from "./drizzle-stores";
import { createDeployedCalendar } from "./calendar/deployed-calendar";
import { migrate } from "./migrate";
import { createConsentReader } from "./auth/identity-consent";
import { googleCalendarClientFromEnv } from "./setup-from-env";
import { createHistorySource, createTimetableSource } from "./sheets/export-sources";
import { InMemorySheetExportStore, SheetExportService } from "./sheets/sheet-export";

/** A technical tick, not a user rule: interval and debounce come from the user's settings. */
const CALENDAR_TICK_MS = 10_000;

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
// Connections live in PostgreSQL so they survive a restart.
const database = createDb(config.databaseUrl);
await migrate(database.db);
const url = (name: "identity" | "schedule" | "budget" | "notify") =>
  process.env[`${name.toUpperCase()}_URL`] ?? `http://localhost:${servicePort(name)}`;
const now = () => new Date();
// There is no Sheets client yet, so an export is refused as not_linked before any client call.
const unavailable = async (): Promise<never> => {
  throw new Error("google_client_not_configured");
};
const exporter = new SheetExportService({
  client: { createSpreadsheet: unavailable, writeTab: unavailable },
  store: new InMemorySheetExportStore(),
  accessToken: async () => null,
  folderId: async () => undefined,
  timetable: createTimetableSource({
    scheduleUrl: url("schedule"),
    identityUrl: url("identity"),
    now,
  }),
  history: createHistorySource(url("budget")),
  labels: sheetLabels(config.uiLanguage),
  now,
});
const consent = (kind: "google_sync" | "apple_calendar_sync") =>
  createConsentReader({ identityUrl: url("identity"), kind });
const google = googleCalendarClientFromEnv(process.env, config.uiLanguage, now);
const links = createDrizzleLinkStore(database.db);
const apple = createDrizzleAppleCredentialStore(database.db, config.sessionSecret);
const chosenProviders = createDrizzleChosenProviders(database.db);
const calendar = createDeployedCalendar({
  identityUrl: url("identity"),
  scheduleUrl: url("schedule"),
  notifyUrl: url("notify"),
  links,
  apple,
  chosenStore: chosenProviders,
  stateStore: createDrizzleCalendarStateStore(database.db),
  eventMap: (provider) => createDrizzleEventMap(database.db, provider),
  google,
  encryptionKey: config.sessionSecret,
  language: config.uiLanguage,
  onError: (code) => app.log.error({ code }, "calendar sync failed"),
});
const app: Awaited<ReturnType<typeof createApp>> = await createApp(config, {
  nats,
  exporter,
  chosenProviders,
  calendar: {
    coordinator: calendar.coordinator,
    auto: { users: calendar.users, tickMs: CALENDAR_TICK_MS },
  },
  // Without a Google OAuth client and WEB_URL the Google link routes are not mounted.
  ...(google
    ? {
        syncAuth: {
          google,
          store: links,
          webUrl: process.env.WEB_URL,
          hasConsent: consent("google_sync"),
        },
      }
    : {}),
  appleSetup: {
    credentials: apple,
    hasConsent: consent("apple_calendar_sync"),
  },
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void app
      .close()
      .then(() => nats.drain())
      .then(() => database.close());
  });
}
