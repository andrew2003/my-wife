import { randomUUID } from "node:crypto";
import type { AppConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION } from "@my-wife/contracts";
import { subject } from "@my-wife/service-kit";
import { createApp, type AiDeps } from "./app";
import { loadSummaryJobConfig, startSummaryJob } from "./conversation";
import { pickFallbackModel } from "./keys";
import { createEvidenceConsentReader } from "./evidence";
import { createKeyedProvider, createProvider, type LlmProvider } from "./llm";
import { createHttpEmbedder } from "./memory";
import { createSettingsReader } from "./settings";
import { createWakeConsentReader } from "./wake/consent-reader";
import { ProviderVisionModel, visionTarget } from "./wake/provider-vision-model";
import { startWakePrivacy, type EventSource } from "./wake/privacy-wiring";

/** One minute: far below any retention time, which is set in hours. */
const SWEEP_INTERVAL_MS = 60_000;

export type DeployedDeps = Omit<AiDeps, "nats"> & {
  nats: EventSource &
    NonNullable<AiDeps["nats"]> & { publish?(subject: string, data: string): void };
  identityUrl: string;
  fetchFn?: typeof fetch;
  sweepIntervalMs?: number;
  /** How often conversations are summarised; `AI_SUMMARY_JOB_MINUTES` by default. */
  summaryIntervalMs?: number;
};

/**
 * The provider of the deployed mail template reader. The fake provider costs nothing, so its
 * estimated tokens do not count towards the user's day; any other provider is metered and capped.
 */
export function createTemplateReadProvider(
  app: { meterProvider: (inner: LlmProvider) => LlmProvider },
  provider: LlmProvider = createProvider(),
): LlmProvider {
  return provider.id === "fake" ? provider : app.meterProvider(provider);
}

/**
 * The app of the container entry point: `createApp` with the user's own model for chat and wake
 * photos, the timer of the conversation summary job, plus what keeps wake photos and evidence files private: the real consent checks and the
 * deletion of wake photos on events and on time. Everything stops with `app.close()`.
 */
export async function createDeployedApp(config: AppConfig, deps: DeployedDeps) {
  const {
    identityUrl,
    fetchFn,
    sweepIntervalMs = SWEEP_INTERVAL_MS,
    summaryIntervalMs = loadSummaryJobConfig().intervalMs,
    ...rest
  } = deps;
  const vision = {
    resolveKey: (userId: string) => app.llmKeys.resolve(userId, "primary"),
    listModels: async (userId: string) => (await app.llmKeys.models(userId)).models,
    fetchFn,
  };
  const readSettings = rest.readSettings ?? createSettingsReader(identityUrl);
  // A saved fallback key, else the next suitable model of the primary key (spec 30 section 3).
  const fallbackKey = async (userId: string) => {
    const saved = await app.llmKeys.resolve(userId, "fallback");
    if (saved) return saved;
    const key = await app.llmKeys.resolve(userId, "primary");
    if (!key) return null;
    const { models } = await app.llmKeys.models(userId);
    const model = pickFallbackModel(key.provider, models, key.model);
    return model ? { ...key, model } : null;
  };
  const app = await createApp(config, {
    ...rest,
    fetchFn,
    fallbackProvider:
      rest.fallbackProvider ??
      createKeyedProvider({ resolveKey: fallbackKey, readSettings, fetchFn }),
    hasFallback: rest.hasFallback ?? (async (userId) => (await fallbackKey(userId)) !== null),
    provider:
      rest.provider ??
      createKeyedProvider({
        resolveKey: vision.resolveKey,
        readSettings,
        fetchFn,
      }),
    embedder: rest.embedder ?? createHttpEmbedder({ resolveKey: vision.resolveKey, fetchFn }),
    visionModel: rest.visionModel ?? new ProviderVisionModel(vision),
    // Without a model that can look at a photo the wake check-in is a button, not a photo.
    hasVisionModel:
      rest.hasVisionModel ??
      (async (userId) => (await visionTarget(vision, userId).catch(() => null)) !== null),
    publish: async (event) => {
      if (event.name !== "ai.photo_graded" || !event.userId || !deps.nats.publish) {
        return rest.publish?.(event);
      }
      // schedule reads this one from the bus, so it goes out as a full event envelope.
      deps.nats.publish(
        subject(config.natsSubjectPrefix, event.name),
        JSON.stringify({
          id: randomUUID(),
          type: event.name,
          occurredAt: (deps.now ?? (() => new Date()))().toISOString(),
          userId: event.userId,
          schemaVersion: EVENT_SCHEMA_VERSION,
          payload: event.payload,
        }),
      );
    },
    hasWakePhotoConsent: createWakeConsentReader(identityUrl, fetchFn),
    // Set here too, so that no wiring of the entry point can read a file without the consent.
    hasEvidenceConsent:
      rest.hasEvidenceConsent ?? createEvidenceConsentReader(identityUrl, fetchFn),
  });
  const privacy = startWakePrivacy({
    nats: deps.nats,
    prefix: config.natsSubjectPrefix,
    wake: app.wakePhotos,
    faults: app.faultSource,
    now: deps.now ?? (() => new Date()),
    sweepIntervalMs,
    log: app.log,
  });
  app.addHook("onClose", async () => privacy.stop());
  const summaryJob = startSummaryJob(app.runSummaries, {
    intervalMs: summaryIntervalMs,
    warn: (fields, message) => app.log.warn(fields, message),
  });
  app.addHook("onClose", async () => summaryJob.stop());
  return app;
}
