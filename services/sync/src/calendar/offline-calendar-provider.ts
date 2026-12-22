import { diffEvents } from "./calendar-reconciliation";
import type { CalendarItem, ProviderCalendar } from "./calendar-providers";

/**
 * The calendar of the demo: no network, but it remembers what it was given, so a compare after
 * a schedule change shows the difference and the next sync repairs it. Memory only.
 */
export class OfflineCalendarProvider implements ProviderCalendar {
  private readonly users = new Map<string, Map<string, CalendarItem>>();

  async upsert(userId: string, item: CalendarItem) {
    this.events(userId).set(item.id, { ...item });
  }

  async remove(userId: string, entityId: string) {
    this.events(userId).delete(entityId);
  }

  async reconcile(userId: string, items: CalendarItem[]) {
    this.users.set(userId, new Map(items.map((i) => [i.id, { ...i }])));
  }

  async verify(userId: string, items: CalendarItem[]) {
    const events = [...this.events(userId).values()];
    return { ...diffEvents(items, events), providerCount: events.length, events };
  }

  private events(userId: string) {
    let held = this.users.get(userId);
    if (!held) this.users.set(userId, (held = new Map()));
    return held;
  }
}
