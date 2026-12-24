import {
  SETTINGS,
  type ActionItem,
  type ActionItemKind,
  type ActionItemReport,
  type ActionItemView,
  type NextDigest,
  type ServiceName,
  type TimeRange,
} from "@my-wife/contracts";
import { isInQuietHours } from "../dispatch/dispatcher";

/** Per-user value read from the settings registry. */
export interface ActionItemSettings {
  /** `notify.todo_due_reminder_hours`; defaults to the registry default. */
  dueReminderHours?: number;
  /** `calendar.time_zone`; defaults to the registry default. */
  timeZone?: string;
  /** `notify.morning_digest_time`; defaults to the registry default. */
  morningDigestTime?: string;
  /** `notify.evening_digest_time`; defaults to the registry default. */
  eveningDigestTime?: string;
  /** `notify.todo_digest_enabled`; defaults to the registry default. */
  todoDigestEnabled?: boolean;
  /** `notify.quiet_hours`; defaults to the registry default. */
  quietHours?: TimeRange;
  /** `notify.delivery_retries`: how often a failed digest is tried again. */
  deliveryRetries?: number;
  /** `monitor.urgent_min_gap_minutes`: between two urgent chat messages. */
  urgentMinGapMinutes?: number;
}

export interface ActionItemServiceDeps {
  /** Time is a parameter so the due reminder can be simulated. */
  now: () => Date;
  settings: { get(userId: string): Promise<ActionItemSettings> };
  /**
   * Sends one digest message that lists the given items. `false` means no chat took it, so the
   * items are not marked as messaged.
   */
  sendDigest: (userId: string, items: ActionItem[], slot?: string) => Promise<boolean | void>;
  /** Where items and their facts live; in memory when absent. */
  store?: ActionItemStore;
}

/** The identity of one item. */
export interface ActionItemRef {
  ownerService: ServiceName;
  kind: ActionItemKind;
  ref: string;
}

/** What the To do screen reads. */
export interface ActionItemsView {
  items: ActionItemView[];
  doneTodayCount: number;
  nextDigest: NextDigest | null;
}

export interface ActionItemService {
  /**
   * Replaces the owner's complete set; items it no longer reports are resolved and gone.
   * With `covers`, the set is complete only for the items it accepts and the others stay.
   * Returns the items that were not open before.
   */
  sync(
    userId: string,
    ownerService: ServiceName,
    items: ActionItemReport[],
    covers?: (item: ActionItem) => boolean,
  ): Promise<ActionItem[]>;
  /** Whether the user's quiet hours are running now. */
  isQuiet(userId: string): Promise<boolean>;
  /** Open items only. */
  list(userId: string): Promise<ActionItem[]>;
  /** Whether the item was resolved and not reported again; forgotten after a while. */
  isResolved(userId: string, ref: ActionItemRef): Promise<boolean>;
  /** Open items with the messaged facts, the done-today count and the next digest preview. */
  view(userId: string): Promise<ActionItemsView>;
  /**
   * Records a separate bot message about an open item at the current time. It counts as a mention
   * for the digest rule. Returns false when no such open item exists.
   */
  markMessaged(userId: string, ref: ActionItemRef): Promise<boolean>;
  /**
   * The digest rule: sends one digest of the items not yet messaged (plus those whose due time
   * came within the reminder window and were not reminded); nothing when there are none or
   * `notify.todo_digest_enabled` is off. Every item sent to a chat gets the time of the digest
   * as its `messagedAt`; a digest that reached no chat marks nothing.
   * Returns the number of items the digest listed, whether or not a chat took it; 0 when no
   * digest was sent.
   */
  runDigest(userId: string, slot?: string): Promise<number>;
  /** Users with action items, for the scheduled digest. */
  userIds(): Promise<string[]>;
}

export interface StoredActionItem {
  key: string;
  item: ActionItem;
  /** A message (digest or separate) already mentioned the item. */
  messaged: boolean;
  dueReminded: boolean;
  messagedAt: string | null;
  /** Set when the owner stops reporting the item; the row is kept for the done-today count. */
  resolvedAt: string | null;
}

export interface ActionItemStore {
  /** Every row of the user, open and resolved, in insertion order. */
  list(userId: string): Promise<StoredActionItem[]>;
  put(userId: string, record: StoredActionItem): Promise<void>;
  remove(userId: string, key: string): Promise<void>;
  /** Users that have at least one row; for the scheduled digest. */
  userIds(): Promise<string[]>;
}

export class InMemoryActionItemStore implements ActionItemStore {
  private readonly byUser = new Map<string, Map<string, StoredActionItem>>();
  async list(userId: string) {
    return [...(this.byUser.get(userId)?.values() ?? [])].map((r) => ({ ...r }));
  }
  async put(userId: string, record: StoredActionItem) {
    let rows = this.byUser.get(userId);
    if (!rows) this.byUser.set(userId, (rows = new Map()));
    rows.set(record.key, { ...record });
  }
  async remove(userId: string, key: string) {
    this.byUser.get(userId)?.delete(key);
  }
  async userIds() {
    return [...this.byUser.entries()].filter(([, rows]) => rows.size > 0).map(([id]) => id);
  }
}

const HOUR_MS = 3_600_000;
/** Resolved rows are only needed for the done-today count. */
const RESOLVED_KEEP_MS = 48 * HOUR_MS;
/** Everything on the list waits for the user; leftover optional setup is not pressing (ADR 0058). */
const isUrgentByDefault = (kind: ActionItemKind) => kind !== "setup_incomplete";
const keyOf = (item: { ownerService: string; kind: string; ref: string }) =>
  `${item.ownerService}:${item.kind}:${item.ref}`;
const localDay = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone }).format(at);

export function createActionItemService(deps: ActionItemServiceDeps): ActionItemService {
  const store = deps.store ?? new InMemoryActionItemStore();

  /** Settings for what does not send: an unreadable value falls back to the default. */
  const settingsOrDefaults = (userId: string): Promise<ActionItemSettings> =>
    deps.settings.get(userId).catch(() => ({}));

  /** The digest rule (spec 31 section 4): the rows the next digest would mention. */
  function pending(settings: ActionItemSettings, rows: StoredActionItem[]) {
    const enabled = settings.todoDigestEnabled ?? SETTINGS["notify.todo_digest_enabled"].default;
    const windowMs =
      (settings.dueReminderHours ?? SETTINGS["notify.todo_due_reminder_hours"].default) * HOUR_MS;
    const nowMs = deps.now().getTime();
    const inWindow = (t: StoredActionItem) =>
      t.item.dueAt !== null && Date.parse(t.item.dueAt) - nowMs <= windowMs;
    const due = rows.filter((t) => {
      if (!enabled) return false;
      if (!t.messaged) return true;
      return !t.dueReminded && inWindow(t);
    });
    return { due, inWindow };
  }

  /**
   * Every change reads rows and writes them back, so the changes of one user run one after the
   * other; otherwise a sync could undo a message mark made between its read and its write.
   */
  const queues = new Map<string, Promise<unknown>>();
  const exclusive = <T>(userId: string, job: () => Promise<T>): Promise<T> => {
    const next = (queues.get(userId) ?? Promise.resolve()).then(job, job);
    queues.set(userId, next);
    return next;
  };

  const service: ActionItemService = {
    async sync(userId, ownerService, items, covers = () => true) {
      if (items.some((i) => i.ownerService !== ownerService)) {
        throw new Error("action item owner mismatch");
      }
      const nowIso = deps.now().toISOString();
      const nowMs = deps.now().getTime();
      const rows = new Map((await store.list(userId)).map((r) => [r.key, r]));
      const next = new Map(items.map((i) => [keyOf(i), i]));
      for (const [key, row] of rows) {
        if (row.item.ownerService !== ownerService || next.has(key)) continue;
        if (row.resolvedAt === null) {
          if (!covers(row.item)) continue;
          await store.put(userId, { ...row, resolvedAt: nowIso });
        } else if (nowMs - Date.parse(row.resolvedAt) > RESOLVED_KEEP_MS) {
          await store.remove(userId, key);
        }
      }
      const opened: ActionItem[] = [];
      for (const [key, item] of next) {
        const prior = rows.get(key);
        // An item whose condition returned after it was resolved is new.
        const known = prior && prior.resolvedAt === null ? prior : undefined;
        // A changed due time restarts the reminder; the first message is never repeated.
        const dueReminded = known && known.item.dueAt === item.dueAt ? known.dueReminded : false;
        const open: ActionItem = {
          ...item,
          openedAt: item.openedAt ?? known?.item.openedAt ?? nowIso,
          urgent: item.urgent ?? isUrgentByDefault(item.kind),
        };
        if (!known) opened.push(open);
        await store.put(userId, {
          key,
          item: open,
          messaged: known?.messaged ?? false,
          dueReminded,
          messagedAt: known?.messagedAt ?? null,
          resolvedAt: null,
        });
      }
      return opened;
    },

    async isQuiet(userId) {
      const settings = await settingsOrDefaults(userId);
      return isInQuietHours(
        deps.now(),
        settings.quietHours ?? SETTINGS["notify.quiet_hours"].default,
        settings.timeZone ?? SETTINGS["calendar.time_zone"].default,
      );
    },

    async list(userId) {
      return (await store.list(userId)).filter((r) => r.resolvedAt === null).map((r) => r.item);
    },

    async isResolved(userId, ref) {
      const key = keyOf(ref);
      return (await store.list(userId)).some((r) => r.key === key && r.resolvedAt !== null);
    },

    async view(userId) {
      const rows = await store.list(userId);
      const open = rows.filter((r) => r.resolvedAt === null);
      const settings = await settingsOrDefaults(userId);
      const { due } = pending(settings, open);
      const dueKeys = new Set(due.map((r) => r.key));
      const timeZone = settings.timeZone ?? SETTINGS["calendar.time_zone"].default;
      const today = localDay(deps.now(), timeZone);
      const doneTodayCount = rows.filter(
        (r) => r.resolvedAt !== null && localDay(new Date(r.resolvedAt), timeZone) === today,
      ).length;
      return {
        items: open.map((r) => ({
          ...r.item,
          messagedAt: r.messagedAt,
          inNextDigest: dueKeys.has(r.key),
        })),
        doneTodayCount,
        nextDigest:
          due.length === 0
            ? null
            : {
                itemCount: due.length,
                message: { key: "notify.todo_digest", params: { count: due.length } },
              },
      };
    },

    async markMessaged(userId, ref) {
      const key = keyOf(ref);
      const row = (await store.list(userId)).find((r) => r.key === key && r.resolvedAt === null);
      if (!row) return false;
      const { inWindow } = pending(await settingsOrDefaults(userId), []);
      await store.put(userId, {
        ...row,
        messaged: true,
        // A first message already inside the window counts as the reminder too.
        dueReminded: row.dueReminded || inWindow(row),
        messagedAt: deps.now().toISOString(),
      });
      return true;
    },

    userIds: () => store.userIds(),

    async runDigest(userId, slot) {
      const { due, inWindow } = await exclusive(userId, async () => {
        const open = (await store.list(userId)).filter((r) => r.resolvedAt === null);
        if (open.length === 0) return { due: [], inWindow: () => false };
        return pending(await deps.settings.get(userId), open);
      });
      if (due.length === 0) return 0;
      // Sent outside the queue: a slow chat must not hold up the list.
      const reached = await deps.sendDigest(
        userId,
        due.map((t) => t.item),
        slot,
      );
      if (reached === false) return due.length;
      const messagedAt = deps.now().toISOString();
      await exclusive(userId, async () => {
        // Read again: what was resolved or changed while sending must stay as it is now.
        const rows = new Map((await store.list(userId)).map((r) => [r.key, r]));
        for (const t of due) {
          const row = rows.get(t.key);
          if (!row || row.resolvedAt !== null) continue;
          // An item first messaged already inside the window counts as reminded too.
          await store.put(userId, {
            ...row,
            messaged: true,
            dueReminded: row.dueReminded || (row.item.dueAt === t.item.dueAt && inWindow(t)),
            messagedAt,
          });
        }
      });
      return due.length;
    },
  };

  return {
    ...service,
    sync: (userId, ownerService, items, covers) =>
      exclusive(userId, () => service.sync(userId, ownerService, items, covers)),
    markMessaged: (userId, ref) => exclusive(userId, () => service.markMessaged(userId, ref)),
  };
}
