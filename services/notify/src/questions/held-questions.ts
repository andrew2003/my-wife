/**
 * Questions asked in quiet hours (#1476, spec 31 section 1). They are already listed in Messages
 * and answerable there; once quiet hours end each one still open is sent to the chat on its own,
 * because a digest line has no buttons. A refused question is not sent again, like one refused at
 * any other hour (section 3).
 */
import { SETTINGS, type OutboundMessage, type Question } from "@my-wife/contracts";
import { isInQuietHours, type DispatchSettings } from "../dispatch/dispatcher";
import type { HeldStore } from "../reminders/held-store";
import type { QuestionStore } from "./question-service";

/** Question messages are stored as `question-<questionId>`. */
export const QUESTION_MESSAGE_PREFIX = "question-";

const questionIdOf = (message: OutboundMessage) => message.id.slice(QUESTION_MESSAGE_PREFIX.length);

export interface HeldQuestionsDeps {
  held: HeldStore;
  store: QuestionStore;
  now: () => Date;
  settings?: ((userId: string) => Promise<Partial<DispatchSettings>>) | undefined;
  linked: (userId: string) => Promise<boolean>;
  /** True when a linked chat took the question; throws when the chat refuses. */
  deliver: (userId: string, message: OutboundMessage, question: Question) => Promise<boolean>;
  onDelivered: (userId: string, message: OutboundMessage) => Promise<void>;
  onRefused: (userId: string, error: unknown) => Promise<void>;
  log: { warn(obj: object, msg: string): void };
}

export function createHeldQuestions(deps: HeldQuestionsDeps) {
  async function isQuiet(userId: string): Promise<boolean> {
    const settings = (await deps.settings?.(userId)) ?? {};
    return isInQuietHours(
      deps.now(),
      settings.quietHours ?? SETTINGS["notify.quiet_hours"].default,
      settings.timeZone ?? SETTINGS["calendar.time_zone"].default,
    );
  }

  /** Keeps the question for later when it must not reach the chat now. */
  async function hold(userId: string, message: OutboundMessage): Promise<boolean> {
    if (!(await deps.linked(userId))) return false;
    // Never guess quiet hours: unread settings keep the question until a run can read them.
    const quiet = await isQuiet(userId).catch((err: unknown) => {
      deps.log.warn({ err }, "quiet hours not read; a question waits");
      return true;
    });
    if (quiet) await deps.held.add(userId, { message, since: deps.now().toISOString() });
    return quiet;
  }

  async function release(userId: string): Promise<void> {
    const waiting = (await deps.held.list(userId))
      .filter((h) => h.message.class === "question")
      .sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt));
    if (waiting.length === 0) return;
    // The row is written before the question service moves the state on. One still `created` (a
    // crash, or a run in between) is moved on here, so it can be answered and can expire.
    for (const { message } of waiting) {
      await deps.store.transition(questionIdOf(message), ["created"], "delivered_inbox_only");
    }
    if (await isQuiet(userId)) return;
    for (const { message } of waiting) {
      const id = questionIdOf(message);
      const question = (await deps.store.get(id))?.question;
      // Answered, cancelled, expired or already sent questions are only forgotten.
      const open =
        question?.state === "delivered_inbox_only" &&
        deps.now().getTime() < Date.parse(question.expiresAt);
      if (open) {
        try {
          if (await deps.deliver(userId, message, question)) {
            await deps.store.transition(id, ["delivered_inbox_only"], "delivered");
            await deps
              .onDelivered(userId, message)
              .catch((err: unknown) => deps.log.warn({ err }, "after a held question was sent"));
          }
        } catch (err) {
          deps.log.warn({ err }, "a held question was not delivered to the chat");
          await deps.onRefused(userId, err);
        }
      }
      await deps.held.remove(userId, [message.id]);
    }
  }

  return {
    hold,
    async run(): Promise<void> {
      for (const userId of await deps.held.userIds()) {
        // One user's failure must not stop the others.
        await release(userId).catch((err: unknown) =>
          deps.log.warn({ err }, "held questions were not released"),
        );
      }
    },
  };
}
