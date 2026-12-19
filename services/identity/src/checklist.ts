/**
 * Real checks that identity cannot answer from its own data. Each is optional: without it the
 * item stays pending and is reported as not checked. A check that throws counts the same.
 */
export type ChecklistChecks = {
  /** A chat channel is linked and its test message was delivered (owned by `notify`). */
  channelLinked?: (userId: string) => Promise<boolean>;
  /** A key that passed its test call is stored (owned by `ai`). */
  llmKeyValid?: (userId: string) => Promise<boolean>;
  /**
   * A spending and a penalty savings account with every field entered (owned by `budget`) and a
   * mail sender of the admin map, given as `mappedSenders`.
   */
  bankAccountsComplete?: (userId: string, mappedSenders: string[]) => Promise<boolean>;
  /** Such a pair of accounts, each with its test transaction read (`budget` and `ingest`). */
  forwardingVerified?: (userId: string, mappedSenders: string[]) => Promise<boolean>;
};

/** The setup checklist steps of spec 40 section 7, in display order. */
export const CHECKLIST_STEPS = [
  "connect_channel",
  "llm_key",
  "mail_forwarding",
  "notifications_camera_install",
  "do_not_disturb",
] as const;

export type ChecklistStep = (typeof CHECKLIST_STEPS)[number];
export type ChecklistStatus = "done" | "skipped" | "pending";

export type ChecklistItem<S extends string = string> = {
  step: S;
  status: ChecklistStatus;
  /** True when the status came from a real check, false when it only reflects the recorded step. */
  checked: boolean;
};

/** Pure: a passed real check wins; otherwise the recorded step decides (done, skipped, pending). */
export function resolveItem<S extends string>(
  step: S,
  check: boolean | undefined,
  recorded: { skipped: boolean } | undefined,
): ChecklistItem<S> {
  const checked = check !== undefined;
  if (check === true) return { step, status: "done", checked };
  if (recorded?.skipped) return { step, status: "skipped", checked };
  // Only an item with no real check trusts a recorded "done"; a failed check stays pending.
  if (recorded && check === undefined) return { step, status: "done", checked };
  return { step, status: "pending", checked };
}

/** Runs a check; an unwired or failing check yields undefined (not checked). */
export async function runCheck(
  check: ((userId: string) => Promise<boolean>) | undefined,
  userId: string,
): Promise<boolean | undefined> {
  if (!check) return undefined;
  try {
    return await check(userId);
  } catch {
    return undefined;
  }
}
