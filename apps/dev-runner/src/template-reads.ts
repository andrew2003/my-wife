import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createEmailFetcher,
  createProvider,
  handleTemplateReadRequested,
  TemplateReadService,
  type LlmProvider,
} from "@my-wife/ai";
import type { EventEnvelope } from "@my-wife/contracts";
import { handleTemplateReadMessage, type IngestDeps } from "@my-wife/ingest";

/** Bounds the wait for the receipt to be saved; technical values, not user rules. */
const SAVE_POLL_MS = 20;
const SAVE_POLL_ATTEMPTS = 250;

type Log = { warn(fields: object, message: string): void };

export type TemplateReads = {
  /** Takes `template.read_requested`; returns at once, as publishing to the bus does. */
  request(event: EventEnvelope): void;
  /** Waits for the reads in progress; waits for a receipt are given up. */
  stop(): Promise<void>;
};

/**
 * In-process stand-in for the two NATS subscriptions between ingest and ai: the request goes to
 * the template reader of ai, and its `ai.template_read_result` back to ingest.
 */
export function createTemplateReads(opts: {
  ingest: IngestDeps;
  ingestUrl: string;
  provider?: LlmProvider;
  log: Log;
}): TemplateReads {
  const { ingest, log } = opts;
  const running = new Set<Promise<void>>();
  let stopped = false;
  const service = new TemplateReadService({
    provider: opts.provider ?? createProvider(),
    fetchEmail: createEmailFetcher(opts.ingestUrl),
    publish: (result) =>
      handleTemplateReadMessage({ ...ingest, newId: randomUUID }, result, ingest.now()),
    warn: (fields, message) => log.warn(fields, message),
  });

  /**
   * Ingest announces the request just before it saves the receipt. In process the answer would
   * arrive first and be dropped, so the read starts once the receipt waits for it.
   */
  const whenSaved = async (receiptId: string) => {
    for (let attempt = 0; attempt < SAVE_POLL_ATTEMPTS && !stopped; attempt++) {
      const record = await ingest.store.findById(receiptId);
      if (record?.state === "needs_confirmation") return;
      await sleep(SAVE_POLL_MS);
    }
  };

  return {
    request(event) {
      const { receiptId } = event.payload as { receiptId: string };
      const read = whenSaved(receiptId)
        .then(async () => {
          if (!stopped) await handleTemplateReadRequested(service, event);
        })
        // The name only: the message and the error may carry mail content.
        .catch((err: unknown) =>
          log.warn({ errorName: (err as Error).name }, "template read not handled"),
        )
        .finally(() => running.delete(read));
      running.add(read);
    },
    async stop() {
      stopped = true;
      await Promise.all(running);
    },
  };
}
