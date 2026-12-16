import {
  SETTINGS,
  type ActionItem,
  type ActionItemKind,
  type ActionItemReport,
  type ServiceName,
} from "@my-wife/contracts";

/** Per-user value read from the settings registry. */
export interface ActionItemSettings {
  /** `notify.todo_due_reminder_hours`; defaults to the registry default. */
  dueReminderHours?: number;
}

export interface ActionItemServiceDeps {
  /** Time is a parameter so the due reminder can be simulated. */
  now: () => Date;
  settings: { get(userId: string): Promise<ActionItemSettings> };
  /** Sends one digest message that lists the given items. */
  sendDigest: (userId: string, items: ActionItem[]) => Promise<void>;
}

export interface ActionItemService {
  /** Replaces the owner's complete set; items it no longer reports are resolved and gone. */
  sync(userId: string, ownerService: ServiceName, items: ActionItemReport[]): Promise<void>;
  list(userId: string): Promise<ActionItem[]>;
  /**
   * The digest rule: sends one digest of the items not yet messaged (plus those whose due time
   * came within the reminder window and were not reminded); nothing when there are none.
   * Returns the number of items sent.
   */
  runDigest(userId: string): Promise<number>;
}

interface Tracked {
  item: ActionItem;
  messaged: boolean;
  dueReminded: boolean;
}

const HOUR_MS = 3_600_000;
/** Everything on the list waits for the user; leftover optional setup is not pressing (ADR 0058). */
const isUrgentByDefault = (kind: ActionItemKind) => kind !== "setup_incomplete";
const keyOf = (item: ActionItemReport) => `${item.ownerService}:${item.kind}:${item.ref}`;

export function createActionItemService(deps: ActionItemServiceDeps): ActionItemService {
  const byUser = new Map<string, Map<string, Tracked>>();
  const itemsOf = (userId: string) => {
    let items = byUser.get(userId);
    if (!items) byUser.set(userId, (items = new Map()));
    return items;
  };

  return {
    async sync(userId, ownerService, items) {
      if (items.some((i) => i.ownerService !== ownerService)) {
        throw new Error("action item owner mismatch");
      }
      const tracked = itemsOf(userId);
      const next = new Map(items.map((i) => [keyOf(i), i]));
      for (const [key, entry] of tracked) {
        if (entry.item.ownerService === ownerService && !next.has(key)) tracked.delete(key);
      }
      for (const [key, item] of next) {
        const known = tracked.get(key);
        // A changed due time restarts the reminder; the first message is never repeated.
        const dueReminded = known && known.item.dueAt === item.dueAt ? known.dueReminded : false;
        const open: ActionItem = {
          ...item,
          openedAt: item.openedAt ?? known?.item.openedAt ?? deps.now().toISOString(),
          urgent: item.urgent ?? isUrgentByDefault(item.kind),
        };
        tracked.set(key, { item: open, messaged: known?.messaged ?? false, dueReminded });
      }
    },

    async list(userId) {
      return [...itemsOf(userId).values()].map((t) => t.item);
    },

    async runDigest(userId) {
      const tracked = [...itemsOf(userId).values()];
      if (tracked.length === 0) return 0;
      const settings = await deps.settings.get(userId);
      const windowMs =
        (settings.dueReminderHours ?? SETTINGS["notify.todo_due_reminder_hours"].default) * HOUR_MS;
      const nowMs = deps.now().getTime();
      const due = tracked.filter((t) => {
        if (!t.messaged) return true;
        if (t.dueReminded || t.item.dueAt === null) return false;
        return Date.parse(t.item.dueAt) - nowMs <= windowMs;
      });
      if (due.length === 0) return 0;
      await deps.sendDigest(
        userId,
        due.map((t) => t.item),
      );
      for (const t of due) {
        // An item first messaged already inside the window counts as reminded too.
        t.messaged = true;
        t.dueReminded =
          t.item.dueAt !== null && Date.parse(t.item.dueAt) - nowMs <= windowMs
            ? true
            : t.dueReminded;
      }
      return due.length;
    },
  };
}
