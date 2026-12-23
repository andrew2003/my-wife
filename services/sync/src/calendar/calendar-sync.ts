import { createHash } from "node:crypto";
import {
  diffEvents,
  sameEvent,
  type ProviderEvent,
  type ProviderVerification,
} from "./calendar-reconciliation";

/** A task or routine block as it must appear in Google Calendar (lunar dates already solar). */
export type CalendarItem = {
  /** Stable entity id (`task.id`); the mapping table links it to the external id. */
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  /** Minutes before the start for a reminder; absent or 0 means no reminder. */
  reminderMinutes?: number;
};

export type CalendarEventBody = {
  /** External event id, derived from the entity id so a create is idempotent. */
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  reminderMinutes?: number;
};

/** The Google Calendar event resource for a body; a reminder only when minutes > 0. */
export function toGoogleEvent(body: CalendarEventBody) {
  return {
    id: body.id,
    summary: body.title,
    start: { dateTime: body.startsAt },
    end: { dateTime: body.endsAt },
    reminders: body.reminderMinutes
      ? { useDefault: false, overrides: [{ method: "popup", minutes: body.reminderMinutes }] }
      : { useDefault: false, overrides: [] },
  };
}

/** Thrown by the client when an event with that id already exists (HTTP 409). */
export class CalendarEventExistsError extends Error {
  constructor() {
    super("calendar_event_exists");
  }
}

/** Port to Google Calendar; the real HTTP client implements it, tests use a fake. */
export interface CalendarClient {
  createEvent(accessToken: string, body: CalendarEventBody): Promise<void>;
  updateEvent(accessToken: string, id: string, body: CalendarEventBody): Promise<void>;
  deleteEvent(accessToken: string, id: string): Promise<void>;
  /** Every event of the dedicated calendar; needed for verify. */
  listEvents?(accessToken: string): Promise<CalendarEventBody[]>;
}

export type EventMapEntry = { entityId: string; externalId: string; fingerprint: string };

/** Mapping `entity id -> external id` (spec: mapping table). */
export interface EventMap {
  get(userId: string, entityId: string): Promise<EventMapEntry | undefined>;
  put(userId: string, entry: EventMapEntry): Promise<void>;
  delete(userId: string, entityId: string): Promise<void>;
  list(userId: string): Promise<EventMapEntry[]>;
}

export class InMemoryEventMap implements EventMap {
  private rows = new Map<string, EventMapEntry>();
  async get(userId: string, entityId: string) {
    return this.rows.get(`${userId}:${entityId}`);
  }
  async put(userId: string, entry: EventMapEntry) {
    this.rows.set(`${userId}:${entry.entityId}`, { ...entry });
  }
  async delete(userId: string, entityId: string) {
    this.rows.delete(`${userId}:${entityId}`);
  }
  async list(userId: string) {
    const prefix = `${userId}:`;
    return [...this.rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
  }
}

/** Google's HTTP client for the dedicated calendar (events API v3). */
export class GoogleCalendarClient implements CalendarClient {
  private static readonly BASE = "https://www.googleapis.com/calendar/v3/calendars";
  constructor(
    private readonly deps: {
      calendarId: string;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetch: (url: string, init: any) => Promise<Response>;
    },
  ) {}

  private url(id?: string, query = "") {
    const base = `${GoogleCalendarClient.BASE}/${encodeURIComponent(this.deps.calendarId)}/events`;
    return `${base}${id ? `/${encodeURIComponent(id)}` : ""}${query}`;
  }

  private async call(token: string, method: string, url: string, body?: unknown) {
    const res = await this.deps.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res;
  }

  async createEvent(token: string, body: CalendarEventBody) {
    const res = await this.call(token, "POST", this.url(), toGoogleEvent(body));
    if (res.status === 409) throw new CalendarEventExistsError();
    if (!res.ok) throw new Error(`google_calendar_create_failed_${res.status}`);
  }

  async updateEvent(token: string, id: string, body: CalendarEventBody) {
    const res = await this.call(token, "PUT", this.url(id), toGoogleEvent({ ...body, id }));
    if (!res.ok) throw new Error(`google_calendar_update_failed_${res.status}`);
  }

  async deleteEvent(token: string, id: string) {
    const res = await this.call(token, "DELETE", this.url(id));
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      throw new Error(`google_calendar_delete_failed_${res.status}`);
    }
  }

  async listEvents(token: string): Promise<CalendarEventBody[]> {
    const out: CalendarEventBody[] = [];
    let page: string | undefined;
    do {
      const query = `?maxResults=2500&singleEvents=true${page ? `&pageToken=${page}` : ""}`;
      const res = await this.call(token, "GET", this.url(undefined, query));
      if (!res.ok) throw new Error(`google_calendar_list_failed_${res.status}`);
      const json = (await res.json()) as {
        items?: {
          id: string;
          status?: string;
          summary?: string;
          start?: { dateTime?: string };
          end?: { dateTime?: string };
          reminders?: { overrides?: { minutes: number }[] };
        }[];
        nextPageToken?: string;
      };
      for (const e of json.items ?? []) {
        if (e.status === "cancelled" || !e.start?.dateTime || !e.end?.dateTime) continue;
        const minutes = e.reminders?.overrides?.[0]?.minutes;
        out.push({
          id: e.id,
          title: e.summary ?? "",
          startsAt: new Date(e.start.dateTime).toISOString(),
          endsAt: new Date(e.end.dateTime).toISOString(),
          ...(minutes ? { reminderMinutes: minutes } : {}),
        });
      }
      page = json.nextPageToken;
    } while (page);
    return out;
  }
}

export type CalendarSyncDeps = {
  client: CalendarClient;
  map: EventMap;
  /** Null when the link is unusable (revoked consent, not linked): no Google call is made. */
  accessToken(userId: string): Promise<string | null>;
  maskTitles(userId: string): Promise<boolean>;
  /** The user's `sync.calendar_horizon_weeks`. */
  horizonWeeks(userId: string): Promise<number>;
  /** Locale lookup for the title shown when titles are masked. */
  maskedTitle(): string;
};

const HEX = /^(?:[0-9a-f]{2})+$/;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Google event ids allow only a-v and 0-9, so the entity id is hex encoded. */
export const externalEventId = (entityId: string) => Buffer.from(entityId, "utf8").toString("hex");

/** One fixed id per calendar, so connecting again rewrites the event instead of adding one. */
export const SETUP_TEST_EVENT_ID = externalEventId("setup-test");

/** The event written while connecting, to show the user that the calendar works. */
export function setupTestEvent(title: string, now: Date): CalendarEventBody {
  return {
    id: SETUP_TEST_EVENT_ID,
    title,
    startsAt: now.toISOString(),
    endsAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
  };
}

export class CalendarSyncService {
  constructor(private readonly deps: CalendarSyncDeps) {}

  /** Creates the event, or updates the one already mapped; never creates a second. */
  async upsert(userId: string, item: CalendarItem, now: Date): Promise<void> {
    const token = await this.deps.accessToken(userId);
    if (!token) return;
    await this.apply(userId, token, item, now, await this.options(userId));
  }

  async remove(userId: string, entityId: string, _now: Date): Promise<void> {
    const token = await this.deps.accessToken(userId);
    if (!token) return;
    await this.drop(userId, token, entityId);
  }

  /**
   * Makes the calendar match the schedule: creates, updates and deletes. An event edited in the
   * calendar is written again from the web value; only events in the mapping table are touched.
   */
  async reconcile(userId: string, items: CalendarItem[], now: Date): Promise<void> {
    const token = await this.deps.accessToken(userId);
    if (!token) return;
    const wanted = new Set(items.map((i) => i.id));
    for (const entry of await this.deps.map.list(userId)) {
      if (!wanted.has(entry.entityId)) await this.drop(userId, token, entry.entityId);
    }
    const held = await this.forgetAbsent(userId, token);
    const options = await this.options(userId);
    for (const item of items) await this.apply(userId, token, item, now, options, held);
  }

  /**
   * Forgets mappings whose event the calendar does not hold (deleted there, or another account
   * or calendar is connected now), so the events are written again. Returns the events the
   * calendar holds, by id, when it was read.
   */
  private async forgetAbsent(userId: string, token: string) {
    if (!this.deps.client.listEvents) return;
    const mapped = await this.deps.map.list(userId);
    if (mapped.length === 0) return;
    const held = new Map((await this.deps.client.listEvents(token)).map((e) => [e.id, e]));
    for (const entry of mapped) {
      if (!held.has(entry.externalId)) await this.deps.map.delete(userId, entry.entityId);
    }
    return held;
  }

  /**
   * Reads the provider's events and compares them with what the web expects (masked
   * titles, horizon). Throws when the client cannot list or the link is unusable, so the
   * coordinator reports a failure and never an empty proof.
   */
  async verify(userId: string, items: CalendarItem[], now: Date): Promise<ProviderVerification> {
    const token = await this.deps.accessToken(userId);
    if (!token) throw new Error("calendar_not_linked");
    if (!this.deps.client.listEvents) throw new Error("calendar_cannot_read_back");
    const weeks = await this.deps.horizonWeeks(userId);
    const masked = await this.deps.maskTitles(userId);
    const expected: ProviderEvent[] = items
      .filter((i) => Date.parse(i.startsAt) < now.getTime() + weeks * WEEK_MS)
      .map((i) => ({
        id: externalEventId(i.id),
        title: masked ? this.deps.maskedTitle() : i.title,
        startsAt: i.startsAt,
        endsAt: i.endsAt,
        ...(i.reminderMinutes ? { reminderMinutes: i.reminderMinutes } : {}),
      }));
    // The event written while connecting is not part of the schedule, so it is no difference.
    const actual = (await this.deps.client.listEvents(token)).filter(
      (e) => e.id !== SETUP_TEST_EVENT_ID,
    );
    const d = diffEvents(expected, actual);
    const back = (id: string) => (HEX.test(id) ? Buffer.from(id, "hex").toString("utf8") : id);
    return {
      missing: d.missing.map(back),
      extra: d.extra.map(back),
      different: d.different.map(back),
      providerCount: actual.length,
      events: actual.map((e) => ({
        id: back(e.id),
        startsAt: e.startsAt,
        ...(e.reminderMinutes ? { reminderMinutes: e.reminderMinutes } : {}),
      })),
    };
  }

  /** The user's settings of one run; read once, not per event. */
  private async options(userId: string) {
    return {
      weeks: await this.deps.horizonWeeks(userId),
      masked: await this.deps.maskTitles(userId),
    };
  }

  private async apply(
    userId: string,
    token: string,
    item: CalendarItem,
    now: Date,
    { weeks, masked }: { weeks: number; masked: boolean },
    held?: Map<string, CalendarEventBody>,
  ) {
    if (Date.parse(item.startsAt) >= now.getTime() + weeks * WEEK_MS) {
      await this.drop(userId, token, item.id);
      return;
    }
    const body: CalendarEventBody = {
      id: externalEventId(item.id),
      title: masked ? this.deps.maskedTitle() : item.title,
      startsAt: item.startsAt,
      endsAt: item.endsAt,
      ...(item.reminderMinutes ? { reminderMinutes: item.reminderMinutes } : {}),
    };
    // Hashed, so the mapping table holds no title.
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([body.title, body.startsAt, body.endsAt, body.reminderMinutes ?? 0]))
      .digest("hex");
    const mapped = await this.deps.map.get(userId, item.id);
    const found = mapped && held?.get(mapped.externalId);
    const edited = found !== undefined && !sameEvent(body, found);
    if (mapped?.fingerprint === fingerprint && !edited) return;
    if (mapped) {
      await this.deps.client.updateEvent(token, mapped.externalId, body);
    } else {
      try {
        await this.deps.client.createEvent(token, body);
      } catch (e) {
        if (!(e instanceof CalendarEventExistsError)) throw e;
        // The mapping was lost but the event exists: update it instead of duplicating.
        await this.deps.client.updateEvent(token, body.id, body);
      }
    }
    await this.deps.map.put(userId, { entityId: item.id, externalId: body.id, fingerprint });
  }

  private async drop(userId: string, token: string, entityId: string) {
    const mapped = await this.deps.map.get(userId, entityId);
    if (!mapped) return;
    await this.deps.client.deleteEvent(token, mapped.externalId);
    await this.deps.map.delete(userId, entityId);
  }
}
