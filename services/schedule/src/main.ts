import { loadConfig, servicePort } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { connectNats, createDb, subject } from "@my-wife/service-kit";
import { createActionItemPublisher } from "./action-items";
import { createApp, SERVICE_NAME } from "./app";
import { createDrizzleScheduleStores } from "./drizzle-facts";
import { createDrizzleTimetableRows } from "./drizzle-timetable";
import { migrate } from "./migrate";
import { runOnboardingConsumer } from "./onboarding-consumer";
import { startScheduledJobs } from "./scheduler";
import { createSettingsReader } from "./settings";
import { createWakeConsentReader } from "./wake-consent";
import { createWakePorts, runPhotoGradedConsumer } from "./wake-wiring";

const config = loadConfig(process.env);
const identityUrl = process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
const notifyUrl = process.env.NOTIFY_URL ?? `http://localhost:${servicePort("notify")}`;
const aiUrl = process.env.AI_URL ?? `http://localhost:${servicePort("ai")}`;
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
// Routines, their check-ins and reminders, timetable rows and days off survive a restart.
const database = createDb(config.databaseUrl);
await migrate(database.db);
const app = await createApp(config, {
  nats,
  ...createDrizzleScheduleStores(database.db),
  ...createDrizzleTimetableRows(database.db),
  // Check-ins are durable; only a window seen open at `commit` is judged.
  checkinsHeldSince: new Date(0),
  // A check-in that could not be made while we were down is not a miss.
  runningSince: new Date(),
  readSettings: createSettingsReader(identityUrl),
  // The jobs skip a user whose settings cannot be read, rather than act on defaults.
  readJobSettings: createSettingsReader(identityUrl, fetch, { strict: true }),
  publishActionItems: createActionItemPublisher(notifyUrl),
  hasWakePhotoConsent: createWakeConsentReader(identityUrl),
  ...createWakePorts({ aiUrl: () => aiUrl, notifyUrl: () => notifyUrl }),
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
void runPhotoGradedConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  handler: app.onPhotoGraded,
  log: app.log,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

const stopScheduledJobs = startScheduledJobs(app);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopScheduledJobs();
    void app
      .close()
      .then(() => nats.drain())
      .then(() => database.close());
  });
}
