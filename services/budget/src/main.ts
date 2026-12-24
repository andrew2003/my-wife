import { loadConfig, servicePort } from "@my-wife/config";
import { type EventEnvelope } from "@my-wife/contracts";
import { connectNats, subject } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { openBudgetStore } from "./drizzle-ledger";
import { requireBudget } from "./held-receipts";
import {
  CONTRACT_SIGNED_SUBJECT,
  createSettingsReader,
  ONBOARDING_RETRY_DELAYS_MS,
  REPLY_RECEIVED_SUBJECT,
  runEventConsumer,
  runOnboardingConsumer,
  WEEK_CLOSED_SUBJECT,
  WEEK_PLANNED_SUBJECT,
} from "./consumer";
import { createWeekFaultReader } from "./rules-reader";
import { createRuleTermsReader } from "./rule-terms-reader";
import {
  createReceiptReader,
  createReceiptStateReader,
  createRejectionCheck,
} from "./receipt-reader";
import { startReceiptConsumers } from "./receipt-stream";
import { startSpecialModeConsumer } from "./special-mode-stream";
import { startUnknownDeadlineScheduler } from "./unknown-deadline-scheduler";

/**
 * How often owed events are sent again and ended cycles are closed; a technical tick, not a user
 * rule.
 */
const OWED_EVENT_TICK_MS = 60_000;

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const prefix = config.natsSubjectPrefix;
const identityUrl = process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
const rulesUrl = process.env.RULES_URL ?? `http://localhost:${servicePort("rules")}`;
const ingestUrl = process.env.INGEST_URL ?? `http://localhost:${servicePort("ingest")}`;
const ledger = await openBudgetStore(config.databaseUrl);
const app = await createApp(config, {
  nats,
  store: ledger.store,
  balances: ledger.balances,
  specialPeriods: ledger.specialPeriods,
  publish: (event: EventEnvelope) => {
    nats.publish(subject(prefix, event.type), JSON.stringify(event));
  },
  readSettings: createSettingsReader({ identityUrl }),
  readSetupSettings: createSettingsReader({ identityUrl, strict: true }),
  readWeekFaults: createWeekFaultReader({ rulesUrl }),
  readRuleTerms: createRuleTermsReader({ identityUrl }),
  readReceipt: createReceiptReader({ ingestUrl }),
  readReceiptState: createReceiptStateReader({ ingestUrl }),
  isReceiptRejected: createRejectionCheck({ ingestUrl }),
});

void runOnboardingConsumer({
  nats,
  prefix,
  handler: app.onOnboardingStepCompleted,
  retryDelaysMs: ONBOARDING_RETRY_DELAYS_MS,
  log: app.log,
});

// Durable: an event published while budget is down or failing is delivered later.
const receiptConsumers = await startReceiptConsumers({
  nats,
  prefix,
  log: app.log,
  handlers: {
    "receipt.parsed": requireBudget(ledger.store, app.onReceiptParsed),
    "receipt.test_read": app.onTestRead,
    "receipt.unknown": requireBudget(ledger.store, app.onReceiptUnknown),
    "receipt.failed": requireBudget(ledger.store, app.onReceiptFailed),
  },
});

// Durable: a period declared while budget is down still reaches the history (MW-644).
const specialModeConsumer = await startSpecialModeConsumer({
  nats,
  prefix,
  handler: app.onSpecialModeStarted,
  log: app.log,
});

void runEventConsumer({
  nats,
  prefix,
  type: REPLY_RECEIVED_SUBJECT,
  handler: app.onReplyReceived,
  log: app.log,
});

void runEventConsumer({
  nats,
  prefix,
  type: CONTRACT_SIGNED_SUBJECT,
  handler: app.onContractSigned,
  log: app.log,
});

void runEventConsumer({
  nats,
  prefix,
  type: WEEK_CLOSED_SUBJECT,
  handler: app.onWeekClosed,
  log: app.log,
});

void runEventConsumer({
  nats,
  prefix,
  type: WEEK_PLANNED_SUBJECT,
  handler: app.onWeekPlanned,
  log: app.log,
});

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

const owedEventTimer = setInterval(() => {
  app
    .runOwedEventRetry(new Date())
    .then(() => app.runDueCycleCloses(new Date()))
    .catch((err: unknown) => app.log.error({ err }, "event retry failed"));
}, OWED_EVENT_TICK_MS);

// Books unknown spend past its answer deadline (spec 10 section 7).
const unknownDeadlines = startUnknownDeadlineScheduler({
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  keyPrefix: prefix,
  run: app.runUnknownDeadlines,
  now: () => new Date(),
  log: app.log,
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(owedEventTimer);
    void unknownDeadlines
      .stop()
      .then(() => receiptConsumers.stop())
      .then(() => specialModeConsumer.stop())
      .then(() => app.close())
      .then(() => nats.drain())
      .then(() => ledger.close());
  });
}
