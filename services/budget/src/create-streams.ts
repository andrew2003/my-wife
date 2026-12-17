/**
 * One-shot run by compose before `ingest` starts, so that receipt events are stored even while
 * `budget` is down or has never started (MW-400). `budget` also creates the streams on start.
 */
import { loadConfig } from "@my-wife/config";
import { connectNats } from "@my-wife/service-kit";
import { ensureReceiptStreams } from "./receipt-stream";
import { createStreamsOnce } from "./stream-setup";

const ATTEMPTS = 30;
const RETRY_DELAY_MS = 1_000;

const config = loadConfig(process.env);

// Compose only waits for the NATS container to start, not for it to accept connections.
await createStreamsOnce({
  connect: () => connectNats(config.natsUrl, "budget-create-streams"),
  ensure: (nats) => ensureReceiptStreams(nats, config.natsSubjectPrefix),
  attempts: ATTEMPTS,
  retryDelayMs: RETRY_DELAY_MS,
});
