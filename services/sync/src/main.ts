import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME, sheetLabels } from "./app";
import { createHistorySource, createTimetableSource } from "./sheets/export-sources";
import { InMemorySheetExportStore, SheetExportService } from "./sheets/sheet-export";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const url = (name: "identity" | "schedule" | "budget") =>
  process.env[`${name.toUpperCase()}_URL`] ?? `http://localhost:${servicePort(name)}`;
const now = () => new Date();
// There is no real Google client yet, so nobody can be linked here: the routes answer, and an
// export is refused as not_linked before any client call.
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
const app = await createApp(config, { nats, exporter });
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void app.close().then(() => nats.drain());
  });
}
