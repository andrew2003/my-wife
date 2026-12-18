import { SETTINGS } from "@my-wife/contracts";
import type { IngestStore } from "./store";

const DAY_MS = 86_400_000;

export type RetentionDeps = {
  store: IngestStore;
  /** The user's own `ingest.mail_retention_days`; a failed read throws and skips that user. */
  userRetentionDays?: (userId: string) => Promise<number | undefined>;
  /** Service-level value used when the user has none; the registry default applies after it. */
  settings?: { mailRetentionDays?: number };
};

/**
 * Deletes the stored subject and body of every mail older than its user's retention, measured
 * from `now`. Receipts and their parsed fields are kept. A user whose settings cannot be read
 * is skipped (never given the default, which could be shorter than their own value).
 */
export async function purgeExpiredMail(
  deps: RetentionDeps,
  now: Date,
  onError: (err: unknown) => void = () => undefined,
): Promise<{ purged: number; failed: number }> {
  const result = { purged: 0, failed: 0 };
  for (const userId of await deps.store.listMailOwners()) {
    try {
      const days =
        (await deps.userRetentionDays?.(userId)) ??
        deps.settings?.mailRetentionDays ??
        SETTINGS["ingest.mail_retention_days"].default;
      const cutoff = new Date(now.getTime() - days * DAY_MS);
      result.purged += await deps.store.deleteMailReceivedBefore(userId, cutoff);
    } catch (err) {
      result.failed += 1;
      onError(err);
    }
  }
  return result;
}

/** Runs the cleanup at every tick; returns the stop function. */
export function startMailRetention(
  deps: RetentionDeps,
  tickMs: number,
  now: () => Date,
  onError: (err: unknown) => void,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void purgeExpiredMail(deps, now(), onError)
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, tickMs);
  return () => clearInterval(timer);
}
