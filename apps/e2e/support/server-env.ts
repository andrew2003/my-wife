/**
 * Environment of the end-to-end server. Playwright merges `webServer.env` over the shell's
 * environment, so a developer's real Google client values would reach the server unless they are
 * overridden. Empty strings count as unset for both identity's sign-in and sync's calendar client.
 * The suite signs in through the fake provider and never talks to Google.
 */
export const GOOGLE_CLIENT_ENV_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;

export function e2eServerEnv(
  _shell: Record<string, string | undefined>,
  settings: Record<string, string> = {},
): Record<string, string> {
  // DEMO_NOW from the shell would freeze the server clock and break the countdown.
  const blank = Object.fromEntries([...GOOGLE_CLIENT_ENV_KEYS, "DEMO_NOW"].map((key) => [key, ""]));
  return { ...settings, ...blank };
}
