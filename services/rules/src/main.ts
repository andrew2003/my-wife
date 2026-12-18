import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { startRulesEventConsumers } from "./event-streams";
import { openRulesStores } from "./drizzle-stores";
import { startFaultConsumer } from "./fault-stream";
import { createProductionDeps } from "./production";

/** How often silent and overdue faults are settled; a technical tick, not a user rule. */
const FAULT_JOB_TICK_MS = 60_000;

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const records = await openRulesStores(config.databaseUrl);
const app = await createApp(
  config,
  createProductionDeps({ config, env: process.env, nats, stores: records.stores }),
);
const faults = await startFaultConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  app,
  log: app.log,
});
const events = await startRulesEventConsumers({
  nats,
  prefix: config.natsSubjectPrefix,
  app,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

let faultJob: Promise<void> | undefined;
const faultTimer = setInterval(() => {
  // A tick is skipped while the previous one still runs.
  faultJob ??= app.runFaultJob!(new Date())
    .catch((err: unknown) => app.log.error({ err }, "fault job failed"))
    .finally(() => (faultJob = undefined));
}, FAULT_JOB_TICK_MS);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(faultTimer);
    void Promise.all([faults.stop(), events.stop()])
      .then(() => faultJob)
      .then(() => app.close())
      .then(() => nats.drain())
      .then(() => records.close());
  });
}
