import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, createDb, subject } from "@my-wife/service-kit";
import { createActionItemService } from "./action-items/action-item-service";
import { createApp, SERVICE_NAME } from "./app";
import { createDrizzleChannelStores } from "./channels/drizzle-channel-store";
import { channelSecretKey, createChannelServices, webhookBaseUrl } from "./channels/wiring";
import { startNotifyConsumer } from "./consumer";
import { migrate } from "./migrate";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
// Delivery is deferred: main.ts has no dispatcher or persistent store yet, so the digest
// is not sent from here; the dispatcher accepts `runActionItemDigest` once it is built.
const actionItems = createActionItemService({
  now: () => new Date(),
  settings: { get: async () => ({}) },
  sendDigest: async () => {},
});
// Chat bots need the key that seals their tokens; without it the channel routes are not mounted.
const secretKey = channelSecretKey(config.secretsMasterKey);
const database = secretKey ? createDb(config.databaseUrl) : undefined;
if (database) await migrate(database.db);
const channels =
  secretKey && database
    ? createChannelServices({
        secretKey,
        stores: createDrizzleChannelStores(database.db),
        publicBaseUrl: webhookBaseUrl(process.env.WEB_URL),
        clock: { now: () => new Date() },
        publish: async (event) =>
          nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event)),
        locale: config.uiLanguage,
        log: (msg) => console.log(JSON.stringify({ service: SERVICE_NAME, msg })),
      })
    : undefined;
const app = await createApp(config, { nats, actionItems, ...channels });
if (!channels) app.log.warn("SECRETS_MASTER_KEY is not set; chat channels are disabled");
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
    void consumer.done
      .then(() => app.close())
      .then(() => nats.drain())
      .then(() => database?.close());
  });
}
