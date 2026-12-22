import {
  CalendarEventExistsError,
  GoogleCalendarClient,
  setupTestEvent,
} from "../calendar/calendar-sync";
import type { GoogleOAuthClient, TestWriteContext } from "./google-auth";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FetchLike = (url: string, init: any) => Promise<Response>;

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const CALENDARS_URL = "https://www.googleapis.com/calendar/v3/calendars";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const TIMEOUT_MS = 15_000;

export type GoogleCalendarOAuthDeps = {
  clientId: string;
  clientSecret: string;
  /** `<web address>/api/sync/link/google/callback`; registered on the OAuth client. */
  redirectUri: string;
  fetch?: FetchLike;
  now: () => Date;
  /** Name of the dedicated calendar the app creates. */
  calendarName: string;
  testEventTitle: string;
};

/**
 * Google's OAuth and calendar endpoints for the calendar link. Errors carry the step and the
 * HTTP status only, never a code, a token or a response body.
 */
export function createGoogleCalendarOAuthClient(deps: GoogleCalendarOAuthDeps): GoogleOAuthClient {
  const base: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const doFetch: FetchLike = (url, init) =>
    base(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });

  const token = async (params: Record<string, string>) => {
    const res = await doFetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: deps.clientId,
        client_secret: deps.clientSecret,
        ...params,
      }).toString(),
    });
    if (!res.ok) throw new Error(`google_token_failed_${res.status}`);
    return (await res.json()) as { access_token?: string; refresh_token?: string };
  };

  const createCalendar = async (accessToken: string, ctx: TestWriteContext) => {
    const res = await doFetch(CALENDARS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ summary: deps.calendarName }),
    });
    if (!res.ok) throw new Error(`google_calendar_setup_failed_${res.status}`);
    const { id } = (await res.json()) as { id?: string };
    if (!id) throw new Error("google_calendar_setup_no_id");
    // Kept even if the event write fails, so a retry does not make a second calendar.
    await ctx.saveCalendarId(id);
    return id;
  };

  const writeEvent = async (accessToken: string, calendarId: string) => {
    const client = new GoogleCalendarClient({ calendarId, fetch: doFetch });
    const event = setupTestEvent(deps.testEventTitle, deps.now());
    try {
      await client.createEvent(accessToken, event);
    } catch (e) {
      if (!(e instanceof CalendarEventExistsError)) throw e;
      await client.updateEvent(accessToken, event.id, event);
    }
  };

  return {
    buildAuthorizationUrl: ({ scopes, state }) =>
      `${AUTHORIZE_URL}?${new URLSearchParams({
        client_id: deps.clientId,
        redirect_uri: deps.redirectUri,
        response_type: "code",
        scope: scopes.join(" "),
        state,
        access_type: "offline",
        // Without it Google sends no refresh token on a second connect.
        prompt: "consent",
      }).toString()}`,

    async exchangeCode(code) {
      const t = await token({
        grant_type: "authorization_code",
        code,
        redirect_uri: deps.redirectUri,
      });
      if (!t.access_token || !t.refresh_token) throw new Error("google_token_incomplete");
      return { accessToken: t.access_token, refreshToken: t.refresh_token };
    },

    async readAccountEmail(accessToken) {
      const res = await doFetch(USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return null;
      const { email } = (await res.json()) as { email?: unknown };
      return typeof email === "string" && email ? email : null;
    },

    async testWrite(target, accessToken, ctx) {
      // The Sheets link needs the Drive picker, which does not exist yet.
      if (target !== "calendar" || !ctx) throw new Error("google_test_write_unsupported");
      if (!ctx.calendarId) {
        await writeEvent(accessToken, await createCalendar(accessToken, ctx));
        return;
      }
      try {
        await writeEvent(accessToken, ctx.calendarId);
      } catch (e) {
        // The user deleted the calendar since the last link: make a new one.
        if (!(e instanceof Error && e.message.endsWith("_404"))) throw e;
        await writeEvent(accessToken, await createCalendar(accessToken, ctx));
      }
    },

    async refreshAccessToken(refreshToken) {
      const t = await token({ grant_type: "refresh_token", refresh_token: refreshToken });
      if (!t.access_token) throw new Error("google_token_incomplete");
      return { accessToken: t.access_token };
    },

    async revoke(refreshToken) {
      const res = await doFetch(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken }).toString(),
      });
      if (!res.ok) throw new Error(`google_revoke_failed_${res.status}`);
    },
  };
}
