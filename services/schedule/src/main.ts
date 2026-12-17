import { loadConfig, servicePort } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, subject } from "@my-wife/service-kit";
import { createActionItemPublisher } from "./action-items";
import { createApp, SERVICE_NAME } from "./app";
import { runOnboardingConsumer } from "./onboarding-consumer";
import { createSettingsReader } from "./settings";

const config = loadConfig(process.env);
const identityUrl = process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
const notifyUrl = process.env.NOTIFY_URL ?? `http://localhost:${servicePort("notify")}`;
/** How often late tasks are looked for; a technical tick, not a user rule. */
const ACTION_ITEM_TICK_MS = 60_000;
/** How often ended work sessions are announced; well under the heartbeat gap that follows. */
const SESSION_END_TICK_MS = 5_000;
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const app = await createApp(config, {
  nats,
  readSettings: createSettingsReader(identityUrl),
  publishActionItems: createActionItemPublisher(notifyUrl),
  publish: (event: EventEnvelope) => {
    nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event));
  },
});
void runOnboardingConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  handler: app.onOnboardingStepCompleted,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

const actionItemTimer = setInterval(
  () => void app.runActionItemJob(new Date()),
  ACTION_ITEM_TICK_MS,
);
const sessionEndTimer = setInterval(() => void app.runSessionJob(new Date()), SESSION_END_TICK_MS);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(actionItemTimer);
    clearInterval(sessionEndTimer);
    void app.close().then(() => nats.drain());
  });
}
