import {
  ActionItemsResponseSchema,
  type EventEnvelope,
  type EventPayload,
  Locale,
  OutboundMessage,
} from "@my-wife/contracts";
import type { InMemoryInbox } from "@my-wife/notify";

/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 3_600_000;

/**
 * A clock for notify that can be pinned for one call, so a replayed event is stamped with the
 * time it happened and not with the runner start.
 */
export function createDemoNotifyClock(base: () => Date) {
  let pinned: Date | undefined;
  return {
    now: () => pinned ?? base(),
    async at<T>(instant: Date, run: () => Promise<T>): Promise<T> {
      pinned = instant;
      try {
        return await run();
      } finally {
        pinned = undefined;
      }
    },
  };
}

/** Local wall-clock time today as an instant; never later than `now`. */
export function localTimeToday(now: Date, hour: number, minute: number): Date {
  const local = new Date(now.getTime() + ZONE_OFFSET_MS);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const instant = midnight + (hour * 60 + minute) * 60_000 - ZONE_OFFSET_MS;
  return new Date(Math.min(instant, now.getTime()));
}

export interface DemoInboxDeps {
  inbox: InMemoryInbox;
  userId: string;
  /** The simulated time; every message time is today relative to it. */
  now: Date;
  locale: Locale;
  /**
   * Name of the late task, read from the seeded schedule item (see `readLateTaskName`). Without
   * one (no block of today is over yet) there is no late-task message.
   */
  lateTask: string | undefined;
}

/** Time of the unknown 40.000 ₫ expense question, stamped when the bot asked (08:05). */
export const DEMO_QUESTION_TIME = { hour: 8, minute: 5 } as const;

/**
 * The messages of the Inbox artboard that no service sends yet (B-109): the wake-up, the
 * morning digest, the user's web message and the late-task reminder. The budget question is
 * created by notify from the seeded ask; here it is only marked as sent to Telegram. Every bot
 * message counts as delivered to Telegram, as on the canvas.
 */
export async function seedDemoInbox(deps: DemoInboxDeps): Promise<void> {
  const { inbox, userId, now, locale, lateTask } = deps;
  const at = (hour: number, minute: number) => localTimeToday(now, hour, minute);
  const base = {
    locale,
    isWakeUp: false,
  } as const;
  const bot = (
    message: Omit<OutboundMessage, "locale" | "isWakeUp" | "createdAt"> & { isWakeUp?: boolean },
    time: Date,
  ): OutboundMessage => ({ ...base, ...message, createdAt: time.toISOString() });

  const botMessages: OutboundMessage[] = [
    bot(
      {
        id: "demo-inbox-wake-up",
        class: "urgent",
        message: { key: "notify.demo.wake_up", params: { occurredAt: at(6, 31).toISOString() } },
        sourceService: "schedule",
        isWakeUp: true,
      },
      at(6, 32),
    ),
    bot(
      {
        id: "demo-inbox-morning-digest",
        class: "digest",
        message: {
          key: "notify.digest.morning",
          params: { count: 6, occurredAt: at(9, 0).toISOString(), amountVnd: 2_240_000 },
        },
        sourceService: "notify",
      },
      at(7, 0),
    ),
    ...(lateTask === undefined
      ? []
      : [
          bot(
            {
              id: "demo-inbox-task-late",
              class: "timed",
              message: {
                key: "notify.demo.task_late",
                params: {
                  task: lateTask,
                  minutes: 20,
                },
              },
              sourceService: "schedule",
              topic: "task",
            },
            at(8, 50),
          ),
        ]),
  ];
  for (const message of botMessages) {
    await inbox.add(userId, { message, pendingDigest: false, delivery: "telegram" });
  }

  const userTime = at(DEMO_QUESTION_TIME.hour, DEMO_QUESTION_TIME.minute);
  await inbox.add(userId, {
    pendingDigest: false,
    thread: {
      author: "user",
      origin: "web",
      text:
        locale === "vi"
          ? "Em ơi, anh vừa chuyển 40k mà quên ghi mã."
          : "Honey, I just transferred 40k and forgot the code.",
    },
    message: {
      id: "demo-inbox-user-message",
      class: "reply",
      message: { key: "notify.thread.user", params: {} },
      locale,
      sourceService: "notify",
      isWakeUp: false,
      topic: "money",
      createdAt: userTime.toISOString(),
    },
  });

  for (const entry of await inbox.list(userId)) {
    if (entry.message.class === "question") {
      await inbox.patch(userId, entry.message.id, { delivery: "telegram" });
    }
  }
}

/** The categories the artboard offers on the open question, in `vi` and `en`. */
const ARTBOARD_OPTIONS = new Set([
  "Ăn uống",
  "Đi lại",
  "Ăn ngoài, cà phê",
  "Food",
  "Transport",
  "Eating out and coffee",
]);

/**
 * The seeded budget question offers every variable category; the artboard draws three. Only the
 * demo seed narrows the options (every one is still a valid answer); budget is unchanged.
 */
export function narrowDemoQuestion(event: EventEnvelope): EventEnvelope {
  if (event.type !== "ask.budget_category") return event;
  const payload = event.payload as EventPayload<"ask.budget_category">;
  const options = payload.options.filter((o) => ARTBOARD_OPTIONS.has(o.labelKey));
  return options.length === 0 ? event : { ...event, payload: { ...payload, options } };
}

/**
 * The name of the task the schedule service reported late, from the open action items; undefined
 * when none is late, as just after midnight.
 */
export async function readLateTaskName(
  notifyUrl: string,
  userId: string,
): Promise<string | undefined> {
  const res = await fetch(`${notifyUrl}/action-items`, { headers: { "x-user-id": userId } });
  const body = ActionItemsResponseSchema.parse(await res.json());
  const item = body.ok ? body.data.items.find((i) => i.kind === "task_late") : undefined;
  const task = item?.title.params?.task;
  return typeof task === "string" ? task : undefined;
}
