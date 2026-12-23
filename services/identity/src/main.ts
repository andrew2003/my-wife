import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, createDb, subject } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { startAuditRetention } from "./audit-retention";
import { createPersistentStores } from "./drizzle-store";
import { createGoogleSignInFromEnv } from "./google-sign-in";
import { migrate } from "./migrate";
import { createSetupChecks } from "./setup-checks";
import { createRuleContextReader, createSignedTermsReader } from "./rule-terms";
import { createSignedCycleLockReader } from "./signed-cycle-lock";
import { createWakeLevelReader } from "./wake-level";

/** How often the audit log is pruned; a technical tick, the retention is an admin setting. */
const AUDIT_RETENTION_TICK_MS = 6 * 60 * 60_000;

const config = loadConfig(process.env);
// Throws when the fake provider is requested in production, so the service never starts.
const googleSignIn = createGoogleSignInFromEnv(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const serviceUrl = (
  envName: string,
  service: "notify" | "ai" | "budget" | "ingest" | "rules" | "schedule",
) => process.env[envName] ?? `http://localhost:${servicePort(service)}`;
const { db, close } = createDb(config.databaseUrl);
// Apply pending SQL migrations (drizzle/*.sql) before serving; each runs once.
await migrate(db);
const stores = createPersistentStores(db);
const app = await createApp(config, {
  nats,
  ...stores,
  publish: (event) =>
    nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event)),
  googleSignIn,
  checks: createSetupChecks({
    notifyUrl: () => serviceUrl("NOTIFY_URL", "notify"),
    aiUrl: () => serviceUrl("AI_URL", "ai"),
    budgetUrl: () => serviceUrl("BUDGET_URL", "budget"),
    ingestUrl: () => serviceUrl("INGEST_URL", "ingest"),
  }),
  signedCycleLock: createSignedCycleLockReader({
    rulesUrl: () => serviceUrl("RULES_URL", "rules"),
  }),
  wakeUpLevel: createWakeLevelReader({
    scheduleUrl: () => serviceUrl("SCHEDULE_URL", "schedule"),
  }),
  ruleContext: createRuleContextReader({
    budgetUrl: () => serviceUrl("BUDGET_URL", "budget"),
  }),
  signedTerms: createSignedTermsReader({
    rulesUrl: () => serviceUrl("RULES_URL", "rules"),
  }),
  webUrl: process.env.WEB_URL,
  bootstrapAdminEmail: process.env.ADMIN_EMAIL,
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

const stopAuditRetention = startAuditRetention(
  stores,
  AUDIT_RETENTION_TICK_MS,
  () => new Date(),
  (err) => app.log.error({ errorName: (err as Error).name }, "audit retention failed"),
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopAuditRetention();
    void app
      .close()
      .then(() => nats.drain())
      .then(close);
  });
}
