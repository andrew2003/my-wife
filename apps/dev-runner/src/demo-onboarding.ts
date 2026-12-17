import { randomUUID } from "node:crypto";
import type { IdentityStore } from "@my-wife/identity";
import type { Runner } from "./runner";

/** A made-up account that has signed in but not started first-time setup (spec 60 section 4). */
export const DEMO_ONBOARDING_USER_ID = "0190a0a0-0000-7000-8000-0000000000e1";
export const DEMO_ONBOARDING_EMAIL = "newcomer@example.test";

/** A second made-up account that has done steps 1 and 2 and starts at step 3 (#924). */
export const DEMO_CONNECTIONS_USER_ID = "0190a0a0-0000-7000-8000-0000000000e3";
export const DEMO_CONNECTIONS_EMAIL = "connections@example.test";
/** A third one that starts at step 4, bank mail (#958). */
export const DEMO_BANK_MAIL_USER_ID = "0190a0a0-0000-7000-8000-0000000000e5";
export const DEMO_BANK_MAIL_EMAIL = "bank-mail@example.test";
/** A fourth one that starts at step 5, the commitment (#958). */
export const DEMO_COMMITMENT_USER_ID = "0190a0a0-0000-7000-8000-0000000000e7";
export const DEMO_COMMITMENT_EMAIL = "commitment@example.test";
/** The setup items of steps 1 and 2. */
const CONNECTIONS_DONE_STEPS = ["tour", "qa_templates"] as const;
/** The recorded items up to step 3; its other items follow from real facts (`demo-setup.ts`). */
const BANK_MAIL_DONE_STEPS = [...CONNECTIONS_DONE_STEPS, "time_zone", "do_not_disturb"] as const;
/** The user's own statements of step 4. */
const COMMITMENT_DONE_STEPS = [
  ...BANK_MAIL_DONE_STEPS,
  "receipt_email_commitment",
  "forwarding_confirmation",
] as const;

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
 * Puts the setup accounts back where they start: state `onboarding`, locale `vi`, no settings,
 * keys or sessions, and the recorded items of the steps each one has done.
 */
export async function seedOnboardingAccount(store: IdentityStore, now: Date): Promise<void> {
  const at = now.toISOString();
  const accounts = [
    { id: DEMO_ONBOARDING_USER_ID, email: DEMO_ONBOARDING_EMAIL, done: [] },
    { id: DEMO_CONNECTIONS_USER_ID, email: DEMO_CONNECTIONS_EMAIL, done: CONNECTIONS_DONE_STEPS },
    { id: DEMO_BANK_MAIL_USER_ID, email: DEMO_BANK_MAIL_EMAIL, done: BANK_MAIL_DONE_STEPS },
    { id: DEMO_COMMITMENT_USER_ID, email: DEMO_COMMITMENT_EMAIL, done: COMMITMENT_DONE_STEPS },
  ];
  for (const { id, email, done } of accounts) {
    await resetSetupAccount(store, id, email, now);
    for (const step of done) {
      await store.saveOnboardingStep({
        userId: id,
        step,
        skipped: false,
        completedAt: at,
        eventAt: at,
      });
    }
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
