import { sheetLabels } from "./app";
import type { GoogleOAuthClient } from "./auth/google-auth";
import { createGoogleCalendarOAuthClient } from "./auth/google-client";

/**
 * The real Google client, or undefined unless the OAuth client and the web address (for the
 * redirect URI, which Google needs absolute) are all configured.
 */
export function googleCalendarClientFromEnv(
  env: Record<string, string | undefined>,
  language: "en" | "vi",
  now: () => Date,
): GoogleOAuthClient | undefined {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret, WEB_URL: web } = env;
  if (!clientId || !clientSecret || !web) return undefined;
  const text = sheetLabels(language);
  return createGoogleCalendarOAuthClient({
    clientId,
    clientSecret,
    redirectUri: `${web.replace(/\/+$/, "")}/api/sync/link/google/callback`,
    now,
    calendarName: text("sync.calendar.name"),
    testEventTitle: text("sync.calendar.test_event_title"),
  });
}
