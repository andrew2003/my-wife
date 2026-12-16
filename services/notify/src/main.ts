import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { createActionItemService } from "./action-items/action-item-service";
import { createApp, SERVICE_NAME } from "./app";
import { startNotifyConsumer } from "./consumer";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
// Delivery is deferred: main.ts has no dispatcher or persistent store yet, so the digest
// is not sent from here; the dispatcher accepts `runActionItemDigest` once it is built.
const actionItems = createActionItemService({
  now: () => new Date(),
  settings: { get: async () => ({}) },
  sendDigest: async () => {},
});
const app = await createApp(config, { nats, actionItems });
const consumer = await startNotifyConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  handlers: app,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    consumer.stop();
    void consumer.done.then(() => app.close()).then(() => nats.drain());
  });
}
