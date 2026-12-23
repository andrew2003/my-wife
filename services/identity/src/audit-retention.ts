import { SETTINGS } from "@my-wife/contracts";
import type { IncidentStore } from "./incidents";
import { PLATFORM_SETTINGS_ID, type IdentityStore } from "./store";

const DAY_MS = 86_400_000;
const RETENTION_KEY = "admin.audit_retention_days";

export type AuditRetentionDeps = { store: IdentityStore; incidentStore: IncidentStore };

/**
 * Deletes the admin audit entries older than `admin.audit_retention_days`: the audit log and the
 * platform's setting changes, which `GET /admin/audit` lists with it. A user's own setting history
 * is not part of it. Returns the number of entries deleted.
 */
export async function pruneAuditLog(deps: AuditRetentionDeps, now: Date): Promise<number> {
  const days =
    ((await deps.store.getSettingOverrides(PLATFORM_SETTINGS_ID))[RETENTION_KEY] as
      number | undefined) ?? (SETTINGS[RETENTION_KEY].default as number);
  // Clamped to the epoch: a very long retention must not become an invalid date.
  const cutoff = new Date(Math.max(0, now.getTime() - days * DAY_MS));
  const logged = await deps.incidentStore.pruneAudit(cutoff);
  return logged + (await deps.store.pruneSettingAudit(PLATFORM_SETTINGS_ID, cutoff));
}

/** Prunes at once and then at every tick; returns the stop function. */
export function startAuditRetention(
  deps: AuditRetentionDeps,
  tickMs: number,
  now: () => Date,
  onError: (err: unknown) => void,
): () => void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void pruneAuditLog(deps, now())
      .catch(onError)
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, tickMs);
  return () => clearInterval(timer);
}
