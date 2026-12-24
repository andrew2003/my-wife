import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, createDb } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { createDurableBreakStore } from "./break-store";
import { createDrizzleBreakBackend } from "./drizzle-breaks";
import { createDrizzleSignalBackend } from "./drizzle-signals";
import { createDrizzleStartBackend } from "./drizzle-starts";
import { createDrizzleTicketBackend } from "./drizzle-tickets";
import { createBreakJournal, createStartJournal, createTicketJournal } from "./start-journal";
import { createDurableTicketStores } from "./ticket-store";
import { startMonitorJobs } from "./jobs";
import { createProductionDeps, ensureFaultStream } from "./production";
import { startSessionConsumer } from "./session-stream";
import { createDurableSignalStore } from "./signals";
import { createDurableStartStore } from "./session-starts";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const prefix = config.natsSubjectPrefix;
// Before the first fault: rules may not have started yet.
await ensureFaultStream(nats, prefix);
// Fault signal ends, session starts, pauses and reason tickets survive a restart.
const database = createDb(config.databaseUrl);
const signals = createDurableSignalStore(createDrizzleSignalBackend(database.db), () =>
  app.log.warn("monitor.signal_storage_failed: will try again"),
);
const starts = createDurableStartStore(
  createDrizzleStartBackend(database.db),
  () => app.log.warn("monitor.start_storage_failed: will try again"),
  await createStartJournal(nats, prefix, (entry) =>
    app.log.warn({ entry }, "monitor.start_journal_entry_unreadable: skipped"),
  ),
);
const ticketStores = createDurableTicketStores(
  createDrizzleTicketBackend(database.db),
  () => app.log.warn("monitor.ticket_storage_failed: will try again"),
  await createTicketJournal(nats, prefix),
);
const breaks = createDurableBreakStore(
  createDrizzleBreakBackend(database.db),
  () => app.log.warn("monitor.break_storage_failed: will try again"),
  await createBreakJournal(nats, prefix),
);
const app = await createApp(config, {
  ...createProductionDeps({ nats, prefix, env: process.env }),
  state: { signals, starts, breaks, ...ticketStores },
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
void signals
  .flush()
  .then(() => starts.flush())
  .then(() => breaks.flush())
  .then(() => ticketStores.tickets.flush());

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
