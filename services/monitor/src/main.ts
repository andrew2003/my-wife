import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { startSessionConsumer } from "./session-stream";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const app = await createApp(config, { nats });
const sessions = await startSessionConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  handle: app.onScheduleSession,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void sessions
      .stop()
      .then(() => app.close())
      .then(() => nats.drain());
  });
}
