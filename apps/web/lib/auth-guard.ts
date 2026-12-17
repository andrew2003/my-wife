import type { CurrentUser } from "./session";

/** Request header carrying the page path; the middleware overwrites whatever a client sent. */
export const PATH_HEADER = "x-mw-path";
export const LOGIN_PATH = "/login";
export const SETUP_PATH = "/onboarding";

/**
 * Where this visitor must go instead of `path`, or null to render it. An active account never sees
 * setup again, and an account still in setup stays on it. `contractSigned` lets such an account
 * through while steps 3 and 4 have no screen yet (issues 666 and 667): until then it cannot finish.
 */
export function guardRedirect(
  path: string | undefined,
  user: CurrentUser | null,
  contractSigned = false,
): string | null {
  if (!user) return path === LOGIN_PATH ? null : LOGIN_PATH;
  if (path === LOGIN_PATH) return user.state === "onboarding" ? SETUP_PATH : "/";
  if (path === SETUP_PATH) return user.state === "active" ? "/" : null;
  if (path === undefined || user.state !== "onboarding") return null;
  return contractSigned ? null : SETUP_PATH;
}
