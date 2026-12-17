import { resolveItem, type ChecklistItem } from "./checklist";
import type { OnboardingStepRecord } from "./store";

/**
 * The first-time setup items of spec 40 section 7, in display order. A required item must be
 * complete before the account can become active; an optional one may be skipped.
 * Language is preselected, so it has no item of its own. The time zone has a default too, but
 * the user must confirm it (ADR 0070). The receipt-email commitment and the forwarding
 * confirmation are the user's own statements (ADR 0074); neither is a consent. The bank accounts
 * and the test read (`mail_forwarding`) come from `budget` and `ingest` (ADR 0082).
 */
export const SETUP_ITEMS = [
  { step: "tour", required: false },
  { step: "qa_templates", required: false },
  { step: "connect_channel", required: true },
  { step: "llm_key", required: true },
  { step: "time_zone", required: true },
  { step: "notifications_camera_install", required: true },
  { step: "receipt_email_commitment", required: true },
  { step: "bank_accounts", required: true },
  { step: "forwarding_confirmation", required: true },
  { step: "mail_forwarding", required: true },
  { step: "do_not_disturb", required: false },
  { step: "sign_contract", required: true },
] as const;

/** Required items with no real check: only their recorded step decides, so it cannot be skipped. */
export const SKIP_FORBIDDEN_STEPS: ReadonlySet<string> = new Set([
  "time_zone",
  "receipt_email_commitment",
  "forwarding_confirmation",
  "sign_contract",
]);

export type SetupStep = (typeof SETUP_ITEMS)[number]["step"];

export type SetupFacts = {
  /** Steps whose completion event was delivered. */
  recorded: Map<string, OnboardingStepRecord>;
  /** Real check results; undefined when there is no check or it could not run. */
  checks: Partial<Record<string, boolean | undefined>>;
};

export type SetupItem = Omit<ChecklistItem, "step"> & { step: SetupStep; required: boolean };

export type SetupProgress = {
  items: SetupItem[];
  /** The first item that is still pending, or null when nothing is left. */
  resumeStep: SetupStep | null;
  /** Required items that are not complete; a skipped required item is not complete. */
  missing: SetupStep[];
};

/** Pure: resolves every item from the facts and names where to resume. */
export function buildSetupProgress(facts: SetupFacts): SetupProgress {
  const items = SETUP_ITEMS.map(({ step, required }): SetupItem => {
    const resolved = resolveItem(step, facts.checks[step], facts.recorded.get(step));
    // An item with a real check fails closed: an unwired or failing check never counts as done.
    const hasCheck = step in facts.checks;
    const status = hasCheck && facts.checks[step] !== true ? "pending" : resolved.status;
    return { ...resolved, status, step, required };
  });
  return {
    items,
    resumeStep: items.find((i) => i.status === "pending")?.step ?? null,
    missing: items.filter((i) => i.required && i.status !== "done").map((i) => i.step),
  };
}
