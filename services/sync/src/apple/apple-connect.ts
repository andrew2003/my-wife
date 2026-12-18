import { setupTestEvent } from "../calendar/calendar-sync";
import { CalDavClient, CalDavError, type AppleCredentialStore } from "./apple-calendar";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FetchLike = (url: string, init: any) => Promise<Response>;

const ICLOUD_URL = "https://caldav.icloud.com/";
const CALENDAR_PATH = "my-wife/";
const TIMEOUT_MS = 15_000;

export type AppleConnectCode =
  "consent_required" | "invalid_credentials" | "apple_unavailable" | "test_event_failed";

export class AppleConnectError extends Error {
  constructor(readonly code: AppleConnectCode) {
    super(code);
  }
}

export type AppleSetupDeps = {
  fetch?: FetchLike;
  credentials: AppleCredentialStore;
  /** The user's `apple_calendar_sync` consent; false means no CalDAV call at all. */
  hasConsent(userId: string): Promise<boolean>;
  now?: () => Date;
  /** Called after the credentials were saved. */
  onConnected?(userId: string): Promise<void> | void;
};

const isICloud = (url: URL) =>
  url.protocol === "https:" &&
  (url.hostname === "icloud.com" || url.hostname.endsWith(".icloud.com"));

/**
 * Connects Apple Calendar: finds the calendar home, creates the dedicated calendar and writes
 * a test event. The credentials are saved only when all of that worked.
 */
export async function connectAppleCalendar(
  deps: AppleSetupDeps,
  userId: string,
  account: { appleId: string; appPassword: string },
  text: { calendarName: string; testEventTitle: string },
): Promise<void> {
  if (!(await deps.hasConsent(userId))) throw new AppleConnectError("consent_required");
  const base: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const doFetch: FetchLike = (url, init) =>
    base(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  const now = (deps.now ?? (() => new Date()))();

  const fail = (e: unknown, otherwise: AppleConnectCode, refusals: number[]) => {
    if (e instanceof AppleConnectError) return e;
    const refused = e instanceof CalDavError && refusals.includes(e.status);
    return new AppleConnectError(refused ? "invalid_credentials" : otherwise);
  };

  let calendarUrl: string;
  try {
    calendarUrl = await findCalendarUrl(doFetch, account);
  } catch (e) {
    throw fail(e, "apple_unavailable", [401, 403]);
  }
  const credentials = { ...account, calendarUrl };
  const client = new CalDavClient(doFetch, credentials, now);
  try {
    await client.ensureCalendar(text.calendarName);
    const event = setupTestEvent(text.testEventTitle, now);
    await client.updateEvent("", event.id, event);
  } catch (e) {
    throw fail(e, "test_event_failed", [401]);
  }
  await deps.credentials.save(userId, credentials);
  await deps.onConnected?.(userId);
}

/** CalDAV discovery: the account's principal, then its calendar home (on a per-user host). */
async function findCalendarUrl(
  doFetch: FetchLike,
  account: { appleId: string; appPassword: string },
): Promise<string> {
  const auth = Buffer.from(`${account.appleId}:${account.appPassword}`).toString("base64");
  const hrefOf = async (url: URL, property: string): Promise<URL> => {
    const res = await doFetch(url.toString(), {
      method: "PROPFIND",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/xml; charset=utf-8",
        Depth: "0",
      },
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><${property === "calendar-home-set" ? "c" : "d"}:${property}/></d:prop></d:propfind>`,
    });
    if (res.status !== 207) throw new CalDavError(res.status, "propfind");
    const match = new RegExp(`<(?:\\w+:)?${property}[^>]*>\\s*<(?:\\w+:)?href[^>]*>([^<]+)</`).exec(
      await res.text(),
    );
    if (!match?.[1]) throw new AppleConnectError("apple_unavailable");
    const next = new URL(match[1].trim(), url);
    // The password goes along with the next request, so it may only be an iCloud host.
    if (!isICloud(next)) throw new AppleConnectError("apple_unavailable");
    return next;
  };
  const principal = await hrefOf(new URL(ICLOUD_URL), "current-user-principal");
  const home = await hrefOf(principal, "calendar-home-set");
  return new URL(CALENDAR_PATH, home.href.endsWith("/") ? home : `${home.href}/`).toString();
}
