import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { startMonitorJobs } from "./jobs";
import { createProductionDeps, ensureFaultStream } from "./production";
import { startSessionConsumer } from "./session-stream";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const prefix = config.natsSubjectPrefix;
// Before the first fault: rules may not have started yet.
await ensureFaultStream(nats, prefix);
const app = await createApp(config, createProductionDeps({ nats, prefix, env: process.env }));
const sessions = await startSessionConsumer({
  nats,
  prefix,
  handle: app.onScheduleSession,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });
const jobs = startMonitorJobs(app, { now: () => new Date(), log: app.log });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    jobs.stop();
    void sessions
      .stop()
      .then(() => app.close())
      .then(() => nats.drain());
  });
}
