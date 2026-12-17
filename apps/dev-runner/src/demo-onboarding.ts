import type { IdentityStore } from "@my-wife/identity";

/** A made-up account that has signed in but not started first-time setup (spec 60 section 4). */
export const DEMO_ONBOARDING_USER_ID = "0190a0a0-0000-7000-8000-0000000000e1";
export const DEMO_ONBOARDING_EMAIL = "newcomer@example.test";

/**
 * Puts the onboarding account back to the start of setup: state `onboarding`, locale `vi`, no
 * steps, settings, keys or sessions, whatever an earlier run left behind.
 */
export async function seedOnboardingAccount(store: IdentityStore, now: Date): Promise<void> {
  const id = DEMO_ONBOARDING_USER_ID;
  const email = DEMO_ONBOARDING_EMAIL;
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
