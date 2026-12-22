import type { LinkStore } from "../auth/google-auth";
import type { ProviderCalendar } from "./calendar-providers";
import {
  CalendarSyncService,
  GoogleCalendarClient,
  type CalendarItem,
  type CalendarSyncDeps,
} from "./calendar-sync";

export type GoogleCalendarDeps = Omit<CalendarSyncDeps, "client"> & {
  /** Holds the id of the dedicated calendar of each user. */
  links: LinkStore;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch: (url: string, init: any) => Promise<Response>;
};

/** The Google Calendar mirror: every call writes to the user's own dedicated calendar. */
export class GoogleCalendarProvider implements ProviderCalendar {
  constructor(private readonly deps: GoogleCalendarDeps) {}

  async upsert(userId: string, item: CalendarItem, now: Date) {
    await (await this.service(userId))?.upsert(userId, item, now);
  }

  async remove(userId: string, entityId: string, now: Date) {
    await (await this.service(userId))?.remove(userId, entityId, now);
  }

  async reconcile(userId: string, items: CalendarItem[], now: Date) {
    await (await this.service(userId))?.reconcile(userId, items, now);
  }

  /** Reading writes nothing; unlike a push, an unusable link is an error. */
  async verify(userId: string, items: CalendarItem[], now: Date) {
    const service = await this.service(userId);
    if (!service) throw new Error("calendar_not_linked");
    return service.verify(userId, items, now);
  }

  private async service(userId: string): Promise<CalendarSyncService | undefined> {
    const calendarId = (await this.deps.links.get(userId, "calendar"))?.calendarId;
    if (!calendarId) return undefined;
    const client = new GoogleCalendarClient({ calendarId, fetch: this.deps.fetch });
    return new CalendarSyncService({ ...this.deps, client });
  }
}
