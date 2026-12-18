import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, createDb } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME, sheetLabels } from "./app";
import {
  createDrizzleAppleCredentialStore,
  createDrizzleChosenProviders,
  createDrizzleLinkStore,
} from "./drizzle-stores";
import { migrate } from "./migrate";
import { createConsentReader } from "./auth/identity-consent";
import { googleCalendarClientFromEnv } from "./setup-from-env";
import { createHistorySource, createTimetableSource } from "./sheets/export-sources";
import { InMemorySheetExportStore, SheetExportService } from "./sheets/sheet-export";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
// Connections live in PostgreSQL so they survive a restart.
const database = createDb(config.databaseUrl);
await migrate(database.db);
const url = (name: "identity" | "schedule" | "budget") =>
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
const app = await createApp(config, {
  nats,
  exporter,
  chosenProviders: createDrizzleChosenProviders(database.db),
  // Without a Google OAuth client and WEB_URL the Google link routes are not mounted.
  ...(google
    ? {
        syncAuth: {
          google,
          store: createDrizzleLinkStore(database.db),
          webUrl: process.env.WEB_URL,
          hasConsent: consent("google_sync"),
        },
      }
    : {}),
  appleSetup: {
    credentials: createDrizzleAppleCredentialStore(database.db, config.sessionSecret),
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
