import { servicePort, type AppConfig } from "@my-wife/config";
import { jetstreamName, subject } from "@my-wife/service-kit";
import { createBudgetReaders, createSigningGate } from "./budget-readers";
import type { RulesDeps } from "./app";
import { createFaultQuestionSender } from "./fault-question";
import { WEB_PROXY_TIMEOUT_MS } from "./evidence";
import { createAiEvidenceReader } from "./evidence-reader";
import type { RulesStores } from "./drizzle-stores";
import { incidentDrainTarget, routineDrainTarget, specialModeDrainTarget } from "./event-streams";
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
  const aiUrl = env.AI_URL ?? `http://localhost:${servicePort("ai")}`;
  const notifyUrl = env.NOTIFY_URL ?? `http://localhost:${servicePort("notify")}`;
  const warn = (msg: string, fields: Record<string, unknown>) =>
    console.warn(JSON.stringify({ level: "warn", msg, ...fields }));
  return {
    nats,
    askReason: createFaultQuestionSender({
      notifyUrl: () => notifyUrl,
      now: () => new Date(),
      warn,
    }),
    evidenceSealKey: evidenceSealKey(config.secretsMasterKey),
    readEvidence: createAiEvidenceReader({ aiUrl: () => aiUrl, warn }),
    evidenceReadBudgetMs: readBudgetMs(env),
    evidenceMaxFiles: positiveInt(env, "EVIDENCE_MAX_FILES"),
    ...opts.stores,
    // A fault is final, and a week is computed, only once the fault, incident, routine
    // and special-mode events stored up to then are read.
    reasonsConsumedUpTo: createDrainCheck(nats, [
      { stream: jetstreamName("FAULTS", prefix), durable: "rules-fault" },
      incidentDrainTarget(prefix),
      routineDrainTarget(prefix),
      specialModeDrainTarget(prefix),
    ]),
    // A fault that has its reason still waits for the events that may waive it.
    waiversConsumedUpTo: createDrainCheck(nats, [
      incidentDrainTarget(prefix),
      specialModeDrainTarget(prefix),
    ]),
    withdrawalsConsumedUpTo: createDrainCheck(nats, [routineDrainTarget(prefix)]),
    ...createBudgetReaders({
      budgetUrl: () => budgetUrl,
      warn,
    }),
    signingGate: createSigningGate({ budgetUrl: () => budgetUrl }),
    ...createUserSettingsReaders({ identityUrl: () => identityUrl }),
    readFaultSettings: createFaultSettingsReader({ identityUrl: () => identityUrl }),
    publish: (event) =>
      nats.publish(subject(config.natsSubjectPrefix, event.type), JSON.stringify(event)),
  };
}

/** An optional operational limit; unset keeps the default, anything else must be a whole number. */
function positiveInt(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const value = env[name];
  if (!value) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number`);
  return n;
}

/** A limit the web proxy would cut off first is refused: an answer could be stored behind an error. */
function readBudgetMs(env: NodeJS.ProcessEnv): number | undefined {
  const ms = positiveInt(env, "EVIDENCE_READ_BUDGET_MS");
  if (ms !== undefined && ms >= WEB_PROXY_TIMEOUT_MS) {
    throw new Error(`EVIDENCE_READ_BUDGET_MS must be below ${WEB_PROXY_TIMEOUT_MS}`);
  }
  return ms;
}

/** The deployment master key seals evidence files; without it evidence is refused, never stored clear. */
function evidenceSealKey(masterKey: string | undefined): Buffer | undefined {
  if (!masterKey) return undefined;
  const key = Buffer.from(masterKey, "base64");
  if (key.length !== 32) throw new Error("SECRETS_MASTER_KEY must be 32 bytes, base64-encoded");
  return key;
}
