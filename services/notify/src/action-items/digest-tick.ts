/**
 * The work of the digest timer (ADR 0142): the action item digest, with the user's items collected
 * just before it, and beside it the retries of refused and held messages.
 */
import { COLLECTION_DEADLINE_MS, withDeadline } from "./collector";
import type { ActionItemService } from "./action-item-service";
import { createActionItemDigestRunner, type ActionItemDigestRunnerDeps } from "./digest-runner";
import { errorDetails } from "./error-details";

export interface ActionItemDigestTickDeps {
  now: () => Date;
  actionItems: Pick<ActionItemService, "userIds" | "runDigest">;
  settings: ActionItemDigestRunnerDeps["settings"];
  /** Accounts that may have items without having any stored yet. */
  activeUserIds: () => Promise<string[]>;
  refresh: (userId: string) => Promise<void>;
  collectionDeadlineMs?: number;
  runNoticeRetries: () => Promise<void>;
  onDigestGivenUp?: (userId: string, err: unknown) => Promise<void>;
  log: { error: (details: object, message: string) => void };
}

export function createActionItemDigestTick(deps: ActionItemDigestTickDeps) {
  const runner = createActionItemDigestRunner({
    now: deps.now,
    userIds: async () => {
      const active = await deps.activeUserIds().catch((err: unknown) => {
        deps.log.error(errorDetails(err), "active users not listed");
        return [];
      });
      return [...new Set([...(await deps.actionItems.userIds()), ...active])];
    },
    settings: deps.settings,
    runDigest: async (userId, slot) => {
      const deadline = deps.collectionDeadlineMs ?? COLLECTION_DEADLINE_MS;
      await withDeadline(deps.refresh(userId), deadline);
      await deps.actionItems.runDigest(userId, slot);
    },
    onGiveUp: deps.onDigestGivenUp,
    log: deps.log,
  });
  return {
    async run(): Promise<void> {
      const results = await Promise.allSettled([runner.run(), deps.runNoticeRetries()]);
      const failed = results.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}
