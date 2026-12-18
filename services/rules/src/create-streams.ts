/**
 * One-shot run by compose before any publisher of a `rules` event starts (budget, schedule,
 * identity), so that the events are stored even while `rules` is down or has never started.
 * `rules` also creates the streams on start.
 */
import { loadConfig } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { ensureRulesStreams } from "./event-streams";
import { createStreamsOnce } from "./stream-setup";

const ATTEMPTS = 30;
const RETRY_DELAY_MS = 1_000;

const config = loadConfig(process.env);

// Compose only waits for the NATS container to start, not for it to accept connections.
await createStreamsOnce({
  connect: () => connectNats(config.natsUrl, "rules-create-streams"),
  ensure: (nats) => ensureRulesStreams(nats, config.natsSubjectPrefix),
  attempts: ATTEMPTS,
  retryDelayMs: RETRY_DELAY_MS,
});
