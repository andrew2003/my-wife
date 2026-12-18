import { servicePort, type AppConfig } from "@my-wife/config";
import { jetstreamName, subject } from "@my-wife/service-kit";
import { createBudgetReaders } from "./budget-readers";
import type { RulesDeps } from "./app";
import type { RulesStores } from "./drizzle-stores";
import { incidentDrainTarget } from "./event-streams";
import { createDrainCheck } from "./fault-stream";
import { createFaultSettingsReader } from "./settings-reader";
import { createUserSettingsReaders } from "./user-settings";

/** What the deployed `rules` container runs with (main.ts). */
export function createProductionDeps(opts: {
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  nats: Parameters<typeof createDrainCheck>[0];
  stores: RulesStores;
}): RulesDeps {
  const { config, env, nats } = opts;
  const prefix = config.natsSubjectPrefix;
  const identityUrl = env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
  const budgetUrl = env.BUDGET_URL ?? `http://localhost:${servicePort("budget")}`;
  return {
    nats,
    ...opts.stores,
    // A fault is final, and a week is computed, only once the fault events and the incident
    // events stored up to then are both read.
    reasonsConsumedUpTo: createDrainCheck(nats, [
      { stream: jetstreamName("FAULTS", prefix), durable: "rules-fault" },
      incidentDrainTarget(prefix),
    ]),
    ...createBudgetReaders({
      budgetUrl: () => budgetUrl,
      warn: (msg, fields) => console.warn(JSON.stringify({ level: "warn", msg, ...fields })),
    }),
    ...createUserSettingsReaders({ identityUrl: () => identityUrl }),
    readFaultSettings: createFaultSettingsReader({ identityUrl: () => identityUrl }),
    publish: (event) =>
      nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event)),
  };
}
