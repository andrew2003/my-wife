import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, subject } from "@my-wife/service-kit";
import { createEvidenceProductionDeps } from "./evidence";
import { createDeployedApp, createTemplateReadProvider } from "./deployed";
import { createModelCheck } from "./handover";
import { SERVICE_NAME } from "./app";
import { openKeyStore } from "./keys";
import { createSettingsReader } from "./settings";
import { createEmailFetcher, runTemplateReadConsumer, TemplateReadService } from "./template";

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const publish = async (event: { name: string; payload: unknown }) =>
  nats.publish(subject(config.natsSubjectPrefix, event.name), JSON.stringify(event));
const keys = await openKeyStore(config.databaseUrl, config);
const identityUrl = process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
const app = await createDeployedApp(config, {
  identityUrl,
  // Evidence files are read by the user's own model, under the `evidence` consent.
  ...createEvidenceProductionDeps({
    identityUrl,
    readSettings: createSettingsReader(identityUrl),
    keys: () => app.llmKeys,
    warn: (fields, message) => app.log.warn(fields, message),
  }),
  keyStore: keys.store,
  memoryStore: keys.memories,
  conversationStore: keys.conversations,
  auditLog: keys.audit,
  nats,
  publish,
  seedSampleCommands: process.env.DEMO_LOGIN === "1",
  ...createModelCheck({
    budgetUrl: () => process.env.BUDGET_URL ?? `http://localhost:${servicePort("budget")}`,
    rulesUrl: () => process.env.RULES_URL ?? `http://localhost:${servicePort("rules")}`,
    readSettings: createSettingsReader(identityUrl),
  }),
});

if (!keys.conversations) app.log.warn("no secrets master key: chat history is kept in memory only");

// `template.read_requested` from ingest: the model has no tools and returns fields only.
void runTemplateReadConsumer({
  nats,
  prefix: config.natsSubjectPrefix,
  service: new TemplateReadService({
    provider: createTemplateReadProvider(app),
    fetchEmail: createEmailFetcher(
      process.env.INGEST_URL ?? `http://localhost:${servicePort("ingest")}`,
    ),
    publish,
    warn: (fields, message) => app.log.warn(fields, message),
  }),
  log: app.log,
}).catch((error: unknown) =>
  app.log.error(
    { errorName: error instanceof Error ? error.name : "unknown" },
    "template read consumer stopped",
  ),
);

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void app
      .close()
      .then(() => nats.drain())
      .then(() => keys.close());
  });
}
