import { createGoogleSignInFromEnv, type IdentityDeps } from "@my-wife/identity";
import { DEMO_USER_EMAIL } from "./demo-state";

type Env = Record<string, string | undefined>;

/**
 * Identity's sign-in wiring (ADR 0044). Demo (`DEMO_LOGIN=1`) and end-to-end
 * (`E2E_SEED_SESSION=1`) runs default to the fake provider signing in the demo user; an explicit
 * `GOOGLE_SIGN_IN` wins. Any other run, and production, gets no default.
 */
export function signInDeps(
  env: Env,
): Pick<IdentityDeps, "googleSignIn" | "webUrl" | "bootstrapAdminEmail"> {
  const demo = env.DEMO_LOGIN === "1" || env.E2E_SEED_SESSION === "1";
  const withDefaults =
    demo && env.NODE_ENV !== "production"
      ? {
          ...env,
          GOOGLE_SIGN_IN: env.GOOGLE_SIGN_IN || "fake",
          GOOGLE_FAKE_EMAIL: env.GOOGLE_FAKE_EMAIL || DEMO_USER_EMAIL,
        }
      : env;
  return {
    googleSignIn: createGoogleSignInFromEnv(withDefaults),
    webUrl: env.WEB_URL,
    bootstrapAdminEmail: env.ADMIN_EMAIL,
  };
}
