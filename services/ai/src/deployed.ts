import type { AppConfig } from "@my-wife/config";
import { createApp, type AiDeps } from "./app";
import { createWakeConsentReader } from "./wake/consent-reader";
import { startWakePrivacy, type EventSource } from "./wake/privacy-wiring";

/** One minute: far below any retention time, which is set in hours. */
const SWEEP_INTERVAL_MS = 60_000;

export type DeployedDeps = Omit<AiDeps, "nats"> & {
  nats: EventSource & NonNullable<AiDeps["nats"]>;
  identityUrl: string;
  fetchFn?: typeof fetch;
  sweepIntervalMs?: number;
};

/**
 * The app of the container entry point: `createApp` plus what keeps wake photos private, the real
 * consent check and their deletion on events and on time. Everything stops with `app.close()`.
 */
export async function createDeployedApp(config: AppConfig, deps: DeployedDeps) {
  const { identityUrl, fetchFn, sweepIntervalMs = SWEEP_INTERVAL_MS, ...rest } = deps;
  const app = await createApp(config, {
    ...rest,
    hasWakePhotoConsent: createWakeConsentReader(identityUrl, fetchFn),
  });
  const privacy = startWakePrivacy({
    nats: deps.nats,
    prefix: config.natsSubjectPrefix,
    wake: app.wakePhotos,
    now: deps.now ?? (() => new Date()),
    sweepIntervalMs,
    log: app.log,
  });
  app.addHook("onClose", async () => privacy.stop());
  return app;
}
