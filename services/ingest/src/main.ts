import { randomUUID } from "node:crypto";
import { loadConfig, servicePort } from "@my-wife/config";
import { connectNats, subject } from "@my-wife/service-kit";
import { createApp, SERVICE_NAME } from "./app";
import { openIngestStores } from "./drizzle-receipts";
import { mailDomainOf } from "./forwarding-address";
import { handleTemplateReadMessage } from "./learning";
import { startOwedRetry } from "./outbox";
import { startMailRetention } from "./retention";
import { createRetentionDeps, createRuntimeDeps } from "./runtime";
import { parseKeyring } from "./sealed";

/** How often events owed after a failed publish are sent again; a technical tick, not a user rule. */
const OWED_EVENT_TICK_MS = 60_000;

/** How often the stored-mail cleanup runs; a technical tick, the retention is a user setting. */
const MAIL_RETENTION_TICK_MS = 6 * 60 * 60_000;

const config = loadConfig(process.env);
const nats = await connectNats(config.natsUrl, SERVICE_NAME);
const ring = config.secretsMasterKey
  ? parseKeyring({
      currentKeyId: config.secretsKeyId,
      masterKey: config.secretsMasterKey,
      previousKeys: config.secretsPreviousKeys,
    })
  : undefined;
const stores = await openIngestStores(config.databaseUrl, ring);
const secret = process.env.INGEST_WEBHOOK_SECRET ?? "";
const mailDomain = mailDomainOf(process.env.DOMAIN);
const ingest = createRuntimeDeps({
  identityUrl: process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`,
  budgetUrl: process.env.BUDGET_URL ?? `http://localhost:${servicePort("budget")}`,
  bankMail: stores.bankMail,
  addresses: stores.addresses,
  forwarding: stores.forwarding,
  store: stores.receipts,
  templates: stores.templates,
  publish: async (event) => {
    nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event));
    // Published only once the server has it; until then the event stays owed.
    await nats.flush();
  },
  secret,
  // Mail is stored encrypted: without the key it is refused for a later delivery.
  canStoreMail: ring !== undefined,
  mailDomain,
});
const app = await createApp(config, { nats, ingest });
// The answer of `ai` to `template.read_requested`; every field is verified against the mail.
const reads = nats.subscribe(subject(config.natsSubjectPrefix, "ai.template_read_result"), {
  queue: SERVICE_NAME,
});
void (async () => {
  for await (const msg of reads) {
    try {
      await handleTemplateReadMessage(
        { ...ingest, newId: randomUUID },
        JSON.parse(msg.string()),
        ingest.now(),
        ({ receiptId }) =>
          app.log.warn({ receiptId }, "template read deferred: identity cannot answer"),
      );
    } catch (err) {
      // The name only: the message and the error may carry mail content.
      app.log.warn({ errorName: (err as Error).name }, "template read result not handled");
    }
  }
})();
const stopOwedRetry = startOwedRetry(ingest, OWED_EVENT_TICK_MS, (err) =>
  // The name only: the error may carry the event.
  app.log.error({ errorName: (err as Error).name }, "event retry failed"),
);
const stopMailRetention = startMailRetention(
  createRetentionDeps({
    identityUrl: process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`,
    store: stores.receipts,
  }),
  MAIL_RETENTION_TICK_MS,
  ingest.now,
  // The name only: the error may carry mail content.
  (err) => app.log.error({ errorName: (err as Error).name }, "mail retention failed"),
);
if (!secret) app.log.warn("INGEST_WEBHOOK_SECRET is not set: the inbound webhook refuses all mail");
if (!ring) app.log.warn("SECRETS_MASTER_KEY is not set: inbound mail is answered with 503");
if (!mailDomain) app.log.warn("DOMAIN is not set: users have no forwarding address");
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? servicePort(SERVICE_NAME)) });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopOwedRetry();
    stopMailRetention();
    void app
      .close()
      .then(() => nats.drain())
      .then(() => stores.close());
  });
}
