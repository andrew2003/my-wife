import { servicePort, type AppConfig } from "@my-wife/config";
import { subject } from "@my-wife/service-kit";
import type { RulesDeps } from "./app";
import type { RulesStores } from "./drizzle-stores";
import { createFaultSettingsReader } from "./settings-reader";

/** What the deployed `rules` container runs with (main.ts). */
export function createProductionDeps(opts: {
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  nats: { isClosed(): boolean; publish(subject: string, data: string): void };
  stores: RulesStores;
}): RulesDeps {
  const { config, env, nats } = opts;
  const identityUrl = env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
  return {
    nats,
    ...opts.stores,
    readFaultSettings: createFaultSettingsReader({ identityUrl: () => identityUrl }),
    publish: (event) =>
      nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event)),
  };
}
