import {
  googleCalendarClientFromEnv,
  type AppleSetupDeps,
  type GoogleOAuthClient,
} from "@my-wife/sync";

/**
 * Stand-ins for Google and Apple, so both calendar connect flows work in development and
 * end-to-end tests without a network call or a real account. Nothing typed leaves the process.
 */

/** The made-up account the demo shows for its offline Google calendar. */
export const DEMO_GOOGLE_ACCOUNT = "demo@example.test";

/** No made-up account next to a real Google OAuth client: the sign-in is then a real one. */
export function demoGoogleAccount(env: Record<string, string | undefined>): string | undefined {
  return googleCalendarClientFromEnv(env, "en", () => new Date()) ? undefined : DEMO_GOOGLE_ACCOUNT;
}

/** "Sign-in" goes straight back to the return path, as if the user had agreed. */
export function createOfflineGoogle(webUrl: string | undefined): GoogleOAuthClient {
  const web = (webUrl || "http://localhost:3100").replace(/\/+$/, "");
  return {
    buildAuthorizationUrl: ({ state }) =>
      `${web}/api/sync/link/google/callback?${new URLSearchParams({ code: "offline", state })}`,
    exchangeCode: async () => ({ refreshToken: "offline", accessToken: "offline" }),
    testWrite: async () => {},
    refreshAccessToken: async () => ({ accessToken: "offline" }),
    revoke: async () => {},
  };
}

/** Answers CalDAV discovery with one calendar home and accepts every write. */
export const offlineCalDav: NonNullable<AppleSetupDeps["fetch"]> = async (url, init) => {
  if (init.method !== "PROPFIND") return new Response(null, { status: 201 });
  const property = url.endsWith("/offline/") ? "calendar-home-set" : "current-user-principal";
  return new Response(`<${property}><href>/offline/</href></${property}>`, { status: 207 });
};
