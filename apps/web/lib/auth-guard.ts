import type { CurrentUser } from "./session";

/** Request header carrying the page path; the middleware overwrites whatever a client sent. */
export const PATH_HEADER = "x-mw-path";
export const LOGIN_PATH = "/login";

/** Where this visitor must go instead of `path`, or null to render it. */
export function guardRedirect(path: string | undefined, user: CurrentUser | null): string | null {
  if (!user) return path === LOGIN_PATH ? null : LOGIN_PATH;
  if (path !== LOGIN_PATH) return null;
  return user.state === "onboarding" ? "/onboarding" : "/";
}
