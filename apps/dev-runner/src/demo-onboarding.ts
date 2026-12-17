import { randomUUID } from "node:crypto";
import type { IdentityStore } from "@my-wife/identity";
import type { Runner } from "./runner";

/** A made-up account that has signed in but not started first-time setup (spec 60 section 4). */
export const DEMO_ONBOARDING_USER_ID = "0190a0a0-0000-7000-8000-0000000000e1";
export const DEMO_ONBOARDING_EMAIL = "newcomer@example.test";

/** A second made-up account that has done steps 1 and 2 and starts at step 3 (#924). */
export const DEMO_CONNECTIONS_USER_ID = "0190a0a0-0000-7000-8000-0000000000e3";
export const DEMO_CONNECTIONS_EMAIL = "connections@example.test";
/** The setup items of steps 1 and 2. */
const CONNECTIONS_DONE_STEPS = ["tour", "qa_templates"] as const;

/** Rewrites an account that is in setup, whatever an earlier run left behind. */
async function resetSetupAccount(store: IdentityStore, id: string, email: string, now: Date) {
  // Removes what an earlier run recorded; does nothing for a new account.
  await store.eraseUserData(id, email);
  await store.saveUser({
    id,
    email,
    state: "onboarding",
    role: "user",
    locale: "vi",
    lastSeenAt: null,
    activatedEventAt: null,
  });
  await store.insertAllowlistEntry({ email, addedBy: "demo-reset", addedAt: now.toISOString() });
}

/**
 * Puts both setup accounts back where they start: state `onboarding`, locale `vi`, no settings,
 * keys or sessions. The first has no step recorded, the second has steps 1 and 2 done.
 */
export async function seedOnboardingAccount(store: IdentityStore, now: Date): Promise<void> {
  await resetSetupAccount(store, DEMO_ONBOARDING_USER_ID, DEMO_ONBOARDING_EMAIL, now);
  await resetSetupAccount(store, DEMO_CONNECTIONS_USER_ID, DEMO_CONNECTIONS_EMAIL, now);
  const at = now.toISOString();
  for (const step of CONNECTIONS_DONE_STEPS) {
    await store.saveOnboardingStep({
      userId: DEMO_CONNECTIONS_USER_ID,
      step,
      skipped: false,
      completedAt: at,
      eventAt: at,
    });
  }
}

/**
 * Announces the finished step 2 of the second account to the running services, so it has the
 * timetable and the budget draft that ending that step makes.
 */
export async function publishConnectionsSetup(runner: Runner, now: Date): Promise<void> {
  await runner.publish({
    id: randomUUID(),
    type: "onboarding.step_completed",
    occurredAt: now.toISOString(),
    userId: DEMO_CONNECTIONS_USER_ID,
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: false },
  });
}
