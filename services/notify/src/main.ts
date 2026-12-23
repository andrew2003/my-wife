import { loadConfig, servicePort } from "@my-wife/config";
import type { EventEnvelope, OutboundMessage } from "@my-wife/contracts";
import { connectNats, createDb, subject } from "@my-wife/service-kit";
import { createDrizzleActionItemStore } from "./action-items/drizzle-action-item-store";
import { buildTodoDigestMessage } from "./action-items/digest-message";
import { createActionItemDigestRunner } from "./action-items/digest-runner";
import { readActiveUserIds } from "./action-items/collector";
import { createActionItemService } from "./action-items/action-item-service";
import { errorDetails } from "./action-items/error-details";
import { createActionItemSettingsReader } from "./action-items/settings";
import { createApp, SERVICE_NAME } from "./app";
import { createAiChat } from "./commands/ai-chat";
import { createAiCommandSource } from "./commands/ai-source";
import { createDrizzleChannelStores } from "./channels/drizzle-channel-store";
import { createUserLocaleReader } from "./channels/user-locale";
import { channelSecretKey, createChannelServices, webhookBaseUrl } from "./channels/wiring";
import { startNotifyConsumer } from "./consumer";
import { migrate } from "./migrate";
import { createDrizzleHeldStore } from "./reminders/drizzle-held-store";
import { createDrizzlePushStore } from "./push/drizzle-push-store";
import { createPushFromEnv } from "./push/wiring";
import { createDeployedWakeCheckin } from "./wake/wake-button";
import { createDeployedWakeLookup, createDeployedWakePhotos } from "./wake/wake-photo";
import { createDrizzleQuestionStore } from "./questions/drizzle-question-store";
import { startQuestionExpiryScheduler } from "./questions/expiry-scheduler";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
// Chat bots need the key that seals their tokens; without it the channel routes are not mounted.
const secretKey = channelSecretKey(config.secretsMasterKey);
const database = secretKey ? createDb(config.databaseUrl) : undefined;
if (database) await migrate(database.db);
// The digest is sent through the app (inbox and linked chat), which is built after the service.
let deliverDigest: (userId: string, message: OutboundMessage) => Promise<void> = async () => {};
const actionItemSettings = {
  get: createActionItemSettingsReader(
    process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`,
  ),
};
const actionItems = createActionItemService({
  store: database && createDrizzleActionItemStore(database.db),
  now: () => new Date(),
  settings: actionItemSettings,
  sendDigest: async (userId, items, slot) =>
    deliverDigest(
      userId,
      buildTodoDigestMessage(userId, items, config.uiLanguage, new Date(), slot),
    ),
});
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
// Web push needs the VAPID keys and the key that seals subscriptions (ADR 0069).
const push =
  database &&
  createPushFromEnv(process.env, {
    secretKey,
    store: createDrizzlePushStore(database.db),
    now: () => new Date(),
    log: (msg) => console.log(JSON.stringify({ service: SERVICE_NAME, msg })),
  });
const publish = async (event: EventEnvelope) =>
  nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event));
// Questions are kept in PostgreSQL so a pending question survives a restart.
const questionStore = database && createDrizzleQuestionStore(database.db);
const app = await createApp(config, {
  nats,
  actionItems,
  // Penalties, faults and open questions are collected here; other owners push their own sets.
  collectActionItems: {
    rulesUrl: () => process.env.RULES_URL ?? `http://localhost:${servicePort("rules")}`,
  },
  push,
  publish,
  questionStore,
  // Held messages are kept in PostgreSQL so they still reach their digest after a restart.
  heldMessages: database && createDrizzleHeldStore(database.db),
  commandSource: createAiCommandSource(
    () => process.env.AI_URL ?? `http://localhost:${servicePort("ai")}`,
  ),
  chat: createAiChat(() => process.env.AI_URL ?? `http://localhost:${servicePort("ai")}`),
  ...channels,
  dispatchSettings: actionItemSettings,
  wakePhotos: createDeployedWakePhotos({
    scheduleUrl: () => process.env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`,
    aiUrl: () => process.env.AI_URL ?? `http://localhost:${servicePort("ai")}`,
  }),
  openWakeChallenge: createDeployedWakeLookup({
    scheduleUrl: () => process.env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`,
  }),
  wakeCheckin: createDeployedWakeCheckin({
    scheduleUrl: () => process.env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`,
  }),
  userLocale: createUserLocaleReader(
    process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`,
  ),
});
deliverDigest = app.deliverOutbound;
if (!channels) app.log.warn("SECRETS_MASTER_KEY is not set; chat channels are disabled");
if (!push) app.log.warn("web push is not configured; push routes answer notify.push_unavailable");
const consumer = await startNotifyConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  handlers: app,
  log: app.log,
});
// Expires questions past their deadline; needs the question table, so only with the database.
const questionExpiry = questionStore
  ? startQuestionExpiryScheduler({
      redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
      keyPrefix: config.natsSubjectPrefix,
      run: app.runQuestionExpiry,
      now: () => new Date(),
      log: app.log,
    })
  : undefined;
// Sends the action item digest at the morning and evening digest times; needs the table to find
// the users, so only with the database. The same tick retries refused routine and review messages
// and sends the digest of messages held by quiet hours.
const digestRunner = createActionItemDigestRunner({
  now: () => new Date(),
  userIds: () => actionItems.userIds(),
  settings: actionItemSettings,
  runDigest: (userId, slot) => actionItems.runDigest(userId, slot),
  log: { error: (details, message) => app.log.error(details, message) },
});
const digestJob = database
  ? startQuestionExpiryScheduler({
      queue: "notify-action-item-digest",
      schedulerId: "action-item-digest",
      redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
      keyPrefix: config.natsSubjectPrefix,
      run: async () => {
        // Collected first, so a digest names what is open now, also if nobody opened the screen.
        try {
          const identityUrl =
            process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
          for (const userId of await readActiveUserIds(identityUrl)) {
            await app.refreshActionItems(userId);
          }
        } catch (err) {
          app.log.error(errorDetails(err), "action items not collected");
        }
        await digestRunner.run();
        await app.runNoticeRetries();
      },
      now: () => new Date(),
      log: app.log,
    })
  : undefined;
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    consumer.stop();
    void Promise.all([questionExpiry?.stop(), digestJob?.stop()])
      .then(() => consumer.done)
      .then(() => app.close())
      .then(() => nats.drain())
      .then(() => database?.close());
  });
}
