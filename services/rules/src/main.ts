import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { startRulesEventConsumers } from "./event-streams";
import { openRulesStores } from "./drizzle-stores";
import { startFaultConsumer } from "./fault-stream";
import { startRulesJobs } from "./jobs";
import { createProductionDeps } from "./production";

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

const jobs = startRulesJobs(app);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void Promise.all([faults.stop(), events.stop()])
      .then(() => jobs.stop())
      .then(() => app.close())
      .then(() => nats.drain())
      .then(() => records.close());
  });
}
