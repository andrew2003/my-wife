import {
  CalendarEventExistsError,
  CalendarSyncService,
  type CalendarClient,
  type CalendarEventBody,
  type CalendarItem,
  type EventMap,
} from "../calendar/calendar-sync";
import type { ProviderCalendar } from "../calendar/calendar-providers";
import { decryptToken, encryptToken } from "../auth/token-crypto";

export type AppleCredentials = {
  appleId: string;
  /** The app-specific password; plaintext only in memory. */
  appPassword: string;
  /** Collection URL of the dedicated calendar the app created (ends with `/`). */
  calendarUrl: string;
};

export interface AppleCredentialStore {
  save(userId: string, credentials: AppleCredentials): Promise<void>;
  load(userId: string): Promise<AppleCredentials | null>;
  /** Removes the stored credentials (consent revoked). */
  delete(userId: string): Promise<void>;
}

/** Encrypts the whole credential blob at rest (AES-256-GCM, same scheme as Google tokens). */
export class InMemoryAppleCredentialStore implements AppleCredentialStore {
  private rows = new Map<string, string>();
  constructor(private readonly secret: string) {}

  async save(userId: string, credentials: AppleCredentials) {
    this.rows.set(userId, encryptToken(JSON.stringify(credentials), this.secret));
  }

  async load(userId: string) {
    const raw = this.rows.get(userId);
    return raw ? (JSON.parse(decryptToken(raw, this.secret)) as AppleCredentials) : null;
  }

  async delete(userId: string) {
    this.rows.delete(userId);
  }

  /** What would be written to the database; for tests only. */
  rawRow(userId: string) {
    return this.rows.get(userId);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FetchLike = (url: string, init: any) => Promise<Response>;

/** Raised for a CalDAV failure; carries the status only, never credentials. */
export class CalDavError extends Error {
  constructor(
    readonly status: number,
    readonly operation: string,
  ) {
    super(`caldav_${operation}_failed_${status}`);
  }
}

const icsStamp = (iso: string) =>
  new Date(iso)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
const icsText = (s: string) =>
  s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

export function toIcs(body: CalendarEventBody, now: Date): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//my-wife//sync//EN",
    "BEGIN:VEVENT",
    `UID:${body.id}@my-wife`,
    `DTSTAMP:${icsStamp(now.toISOString())}`,
    `DTSTART:${icsStamp(body.startsAt)}`,
    `DTEND:${icsStamp(body.endsAt)}`,
    `SUMMARY:${icsText(body.title)}`,
    ...(body.reminderMinutes
      ? [
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          `DESCRIPTION:${icsText(body.title)}`,
          `TRIGGER:-PT${body.reminderMinutes}M`,
          "END:VALARM",
        ]
      : []),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

const CALENDAR_QUERY = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
<d:prop><c:calendar-data/></d:prop>
<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter>
</c:calendar-query>`;

const mkcalendarBody = (name: string) =>
  `<?xml version="1.0" encoding="utf-8"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>${name
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")}</d:displayname></d:prop></d:set></c:mkcalendar>`;

const xmlText = (s: string) =>
  s
    .replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
const icsUnescape = (s: string) =>
  s.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
const fromStamp = (v: string) => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : null;
};

/** Reads the events of a CalDAV multistatus body; entries without a usable UID or time are skipped. */
export function parseCalendarData(xml: string): CalendarEventBody[] {
  const out: CalendarEventBody[] = [];
  for (const m of xml.matchAll(
    /<(?:\w+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:\w+:)?calendar-data>/g,
  )) {
    const lines = xmlText(m[1] ?? "")
      .replace(/\r?\n[ \t]/g, "")
      .split(/\r?\n/);
    const event = lines.slice(
      lines.indexOf("BEGIN:VEVENT") + 1,
      lines.indexOf("END:VEVENT") === -1 ? undefined : lines.indexOf("END:VEVENT"),
    );
    const prop = (name: string) =>
      event
        .find((l) => l.startsWith(`${name}:`) || l.startsWith(`${name};`))
        ?.replace(/^[^:]*:/, "");
    const uid = prop("UID");
    const start = fromStamp(prop("DTSTART") ?? "");
    const end = fromStamp(prop("DTEND") ?? "");
    if (!uid || !start || !end) continue;
    const trigger = /^TRIGGER:-PT(\d+)M$/m.exec(event.join("\n"));
    out.push({
      id: uid.replace(/@my-wife$/, ""),
      title: icsUnescape(prop("SUMMARY") ?? ""),
      startsAt: start,
      endsAt: end,
      ...(trigger ? { reminderMinutes: Number(trigger[1]) } : {}),
    });
  }
  return out;
}

/** Hand-written CalDAV client (no library): MKCALENDAR, PUT, DELETE and REPORT. */
export class CalDavClient implements CalendarClient {
  constructor(
    private readonly fetchFn: FetchLike,
    private readonly creds: AppleCredentials,
    private readonly now: Date,
  ) {}

  private send(method: string, url: string, headers: Record<string, string>, body?: string) {
    const auth = Buffer.from(`${this.creds.appleId}:${this.creds.appPassword}`).toString("base64");
    return this.fetchFn(url, {
      method,
      headers: { Authorization: `Basic ${auth}`, ...headers },
      body,
    });
  }

  private eventUrl(id: string) {
    return `${this.creds.calendarUrl}${id}.ics`;
  }

  /** Creates the dedicated calendar; one that already exists (405) is fine. */
  async ensureCalendar(displayName?: string) {
    const res = await this.send(
      "MKCALENDAR",
      this.creds.calendarUrl,
      displayName ? { "Content-Type": "application/xml; charset=utf-8" } : {},
      displayName ? mkcalendarBody(displayName) : undefined,
    );
    if (!res.ok && res.status !== 405) throw new CalDavError(res.status, "mkcalendar");
  }

  private put(body: CalendarEventBody, id: string, extra: Record<string, string>) {
    return this.send(
      "PUT",
      this.eventUrl(id),
      { "Content-Type": "text/calendar; charset=utf-8", ...extra },
      toIcs(body, this.now),
    );
  }

  async createEvent(_token: string, body: CalendarEventBody) {
    const res = await this.put(body, body.id, { "If-None-Match": "*" });
    if (res.status === 412) throw new CalendarEventExistsError();
    if (!res.ok) throw new CalDavError(res.status, "create");
  }

  async updateEvent(_token: string, id: string, body: CalendarEventBody) {
    const res = await this.put(body, id, {});
    if (!res.ok) throw new CalDavError(res.status, "update");
  }

  /** CalDAV REPORT (calendar-query) for every event of the dedicated calendar. */
  async listEvents(): Promise<CalendarEventBody[]> {
    const res = await this.send(
      "REPORT",
      this.creds.calendarUrl,
      { "Content-Type": "application/xml; charset=utf-8", Depth: "1" },
      CALENDAR_QUERY,
    );
    if (res.status !== 207 && !res.ok) throw new CalDavError(res.status, "report");
    return parseCalendarData(await res.text());
  }

  async deleteEvent(_token: string, id: string) {
    const res = await this.send("DELETE", this.eventUrl(id), {});
    if (!res.ok && res.status !== 404) throw new CalDavError(res.status, "delete");
  }
}

export type AppleCalendarDeps = {
  fetch: FetchLike;
  credentials: AppleCredentialStore;
  /** The user's `apple_calendar_sync` consent; false means no CalDAV call at all. */
  consent(userId: string): Promise<boolean>;
  map: EventMap;
  maskTitles(userId: string): Promise<boolean>;
  horizonWeeks(userId: string): Promise<number>;
  maskedTitle(): string;
  /** Receives non-secret messages only. */
  log?: (message: string) => void;
};

/** Apple Calendar mirror over iCloud CalDAV; same behaviour as the Google mirror. */
export class AppleCalendarProvider implements ProviderCalendar {
  private readonly ready = new Set<string>();
  constructor(private readonly deps: AppleCalendarDeps) {}

  upsert(userId: string, item: CalendarItem, now: Date) {
    return this.run(userId, now, (s) => s.upsert(userId, item, now));
  }

  remove(userId: string, entityId: string, now: Date) {
    return this.run(userId, now, (s) => s.remove(userId, entityId, now));
  }

  reconcile(userId: string, items: CalendarItem[], now: Date) {
    return this.run(userId, now, (s) => s.reconcile(userId, items, now));
  }

  /** Reads the dedicated calendar back; unlike a push, an unusable link is an error. */
  verify(userId: string, items: CalendarItem[], now: Date, opts: { readOnly?: boolean } = {}) {
    return this.run(userId, now, (s) => s.verify(userId, items, now), true, opts.readOnly);
  }

  private async run<T = void>(
    userId: string,
    now: Date,
    op: (s: CalendarSyncService) => Promise<T>,
    strict = false,
    readOnly = false,
  ): Promise<T> {
    const unusable = () => {
      if (strict) throw new Error("calendar_not_linked");
      return undefined as T;
    };
    if (!(await this.deps.consent(userId))) return unusable();
    const creds = await this.deps.credentials.load(userId);
    if (!creds) return unusable();
    const client = new CalDavClient(this.deps.fetch, creds, now);
    const service = new CalendarSyncService({
      client,
      map: this.deps.map,
      accessToken: async () => "caldav",
      maskTitles: this.deps.maskTitles,
      horizonWeeks: this.deps.horizonWeeks,
      maskedTitle: this.deps.maskedTitle,
    });
    try {
      if (!readOnly && !this.ready.has(userId)) {
        await client.ensureCalendar();
        this.ready.add(userId);
      }
      return await op(service);
    } catch (e) {
      this.deps.log?.(
        `apple calendar push failed: ${e instanceof CalDavError ? e.message : "unexpected error"}`,
      );
      throw e;
    }
  }
}
