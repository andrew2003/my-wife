import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, createDb } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { createDrizzleSignalBackend } from "./drizzle-signals";
import { startMonitorJobs } from "./jobs";
import { createProductionDeps, ensureFaultStream } from "./production";
import { startSessionConsumer } from "./session-stream";
import { createDurableSignalStore } from "./signals";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const prefix = config.natsSubjectPrefix;
// Before the first fault: rules may not have started yet.
await ensureFaultStream(nats, prefix);
// The ends of open fault signals survive a restart; sessions and tickets do not yet.
const database = createDb(config.databaseUrl);
const signals = createDurableSignalStore(createDrizzleSignalBackend(database.db), () =>
  app.log.warn("monitor.signal_storage_failed: will try again"),
);
const app = await createApp(config, {
  ...createProductionDeps({ nats, prefix, env: process.env }),
  state: { signals },
});
const sessions = await startSessionConsumer({
  nats,
  prefix,
  handle: app.onScheduleSession,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });
const jobs = startMonitorJobs(app, { now: () => new Date(), log: app.log });
// Not awaited: heartbeats are taken while the database is down; the gap check tries again.
void signals.flush();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    jobs.stop();
    void sessions
      .stop()
      .then(() => app.close())
      .then(() => nats.drain())
      .then(() => database.close());
  });
}
