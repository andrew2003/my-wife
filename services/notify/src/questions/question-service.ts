import {
  EVENT_REGISTRY,
  QuestionKindSchema,
  ServiceNameSchema,
  notifyEvents,
  parseEvent,
  type AskPayload,
  type Locale,
  type OutboundMessage,
  type Question,
  type QuestionState,
} from "@my-wife/contracts";
import type { PublishedEvent } from "../channels/channel-service";
import { isCheckinQuestion } from "./routine-checkin";

export interface StoredQuestion {
  userId: string;
  question: Question;
  /** What the owning service asked about, for example `anomaly:<id>`. */
  subjectRef?: string;
}

type MaybePromise<T> = T | Promise<T>;

export interface QuestionStore {
  /** Returns false when a question with this id already exists (redelivery). */
  create(record: StoredQuestion): MaybePromise<boolean>;
  get(questionId: string): MaybePromise<StoredQuestion | undefined>;
  /** Atomic compare and set; returns false when the state was not `from`. */
  transition(questionId: string, from: QuestionState[], to: QuestionState): MaybePromise<boolean>;
  /** Questions currently in one of the given states. */
  listByState(states: QuestionState[]): MaybePromise<StoredQuestion[]>;
}

export class InMemoryQuestionStore implements QuestionStore {
  private readonly records = new Map<string, StoredQuestion>();
  create(record: StoredQuestion): boolean {
    if (this.records.has(record.question.id)) return false;
    this.records.set(record.question.id, record);
    return true;
  }
  get(questionId: string) {
    return this.records.get(questionId);
  }
  listByState(states: QuestionState[]): StoredQuestion[] {
    return [...this.records.values()].filter((r) => states.includes(r.question.state));
  }
  transition(questionId: string, from: QuestionState[], to: QuestionState): boolean {
    const record = this.records.get(questionId);
    if (!record || !from.includes(record.question.state)) return false;
    record.question = { ...record.question, state: to };
    return true;
  }
}

export interface QuestionServiceDeps {
  store: QuestionStore;
  clock: { now(): Date };
  defaultLocale: Locale;
  publish: (event: PublishedEvent) => Promise<void>;
  /** Resolves `held` when the question waits for quiet hours to end and is not in the chat. */
  deliver: (userId: string, message: OutboundMessage, question: Question) => Promise<void | "held">;
  /** Called after the question reached the chat (not when it is kept for the web inbox only). */
  onDelivered?: (userId: string, message: OutboundMessage) => Promise<void>;
  /** Called once, after the first accepted answer was announced (the thread records it). */
  onAnswered?: (answer: {
    userId: string;
    questionId: string;
    value: string;
    answeredAt: string;
    origin: "web" | "telegram" | "discord";
  }) => Promise<void>;
  /** Receives an error that must not fail the call, such as a failed thread write. */
  logError?: (err: unknown) => void;
}

const OPEN_STATES: QuestionState[] = ["delivered", "delivered_inbox_only"];

export const isCarryOverQuestion = (question: Question | undefined): boolean =>
  question?.sourceService === "schedule" && question.kind === "carry_over";

/**
 * Cancels the pending question about an anomaly that `budget` reports as resolved, for example
 * answered on the web, so a later tap is refused. Answered and expired questions are kept.
 */
export async function closeResolvedQuestion(store: QuestionStore, raw: unknown): Promise<void> {
  const parsed = parseEvent(raw);
  if (!parsed.success || parsed.data.type !== "anomaly.resolved") return;
  const { anomalyId } = parsed.data.payload as { anomalyId: string };
  const pending: QuestionState[] = ["created", ...OPEN_STATES];
  for (const { userId, question, subjectRef } of await store.listByState(pending)) {
    if (userId !== parsed.data.userId || question.sourceService !== "budget") continue;
    if (subjectRef === `anomaly:${anomalyId}`) {
      await store.transition(question.id, pending, "cancelled");
    }
  }
}

/** Questions with quick-reply buttons; the first valid reply wins (spec 31, section 3). */
export class QuestionService {
  constructor(private readonly deps: QuestionServiceDeps) {}

  /**
   * Consumes any event. Only `ask.*` creates a question; every other subject is
   * ignored here, so `anomaly.opened` and friends never reach the chat as a question.
   */
  async handleEvent(raw: unknown): Promise<void> {
    const type = (raw as { type?: unknown } | null)?.type;
    if (typeof type !== "string" || !type.startsWith("ask.")) return;
    const parsed = parseEvent(raw);
    if (!parsed.success) return;
    const event = parsed.data;
    const ask = event.payload as AskPayload;
    const kind = QuestionKindSchema.safeParse(ask.kind);
    const publisher = ServiceNameSchema.parse(EVENT_REGISTRY[event.type].publisher);

    const question: Question = {
      id: ask.questionId,
      sourceService: publisher,
      kind: kind.success ? kind.data : "other",
      options: ask.options,
      expiresAt: ask.expiresAt,
      state: "created",
    };
    const record = { userId: event.userId, question, subjectRef: ask.subjectRef };
    if (!(await this.deps.store.create(record))) return;

    const message: OutboundMessage = {
      id: `question-${question.id}`,
      class: "question",
      message: { key: `notify.question.${question.kind}`, params: ask.params },
      locale: this.deps.defaultLocale,
      sourceService: publisher,
      isWakeUp: false,
      ...(ask.actionItem ? { actionItem: ask.actionItem } : {}),
      createdAt: this.deps.clock.now().toISOString(),
    };
    try {
      if ((await this.deps.deliver(event.userId, message, question)) === "held") {
        await this.deps.store.transition(question.id, ["created"], "delivered_inbox_only");
        return;
      }
      await this.deps.store.transition(question.id, ["created"], "delivered");
      // A failing hook must not turn a delivered question into an inbox-only one.
      await this.deps.onDelivered?.(event.userId, message).catch(() => {});
    } catch {
      // Chat delivery failed: the question stays usable from the web inbox.
      await this.deps.store.transition(question.id, ["created"], "delivered_inbox_only");
    }
  }

  /**
   * Expires every open question whose `expiresAt` has passed and emits
   * `notify.question_expired` once per question; the owning service applies its
   * deadline rule. Time comes from the injected clock, so it can be simulated.
   */
  async expireDue(): Promise<number> {
    const now = this.deps.clock.now().getTime();
    let count = 0;
    for (const { userId, question } of await this.deps.store.listByState(OPEN_STATES)) {
      if (now < Date.parse(question.expiresAt)) continue;
      if (!(await this.deps.store.transition(question.id, OPEN_STATES, "expired"))) continue;
      try {
        await this.deps.publish({
          name: "notify.question_expired",
          payload: notifyEvents["notify.question_expired"].parse({
            questionId: question.id,
            sourceService: question.sourceService,
            kind: question.kind,
          }),
          userId,
        });
        count += 1;
      } catch {
        // Release the claim so the next sweep retries the publish.
        await this.deps.store.transition(question.id, ["expired"], question.state);
      }
    }
    return count;
  }

  /**
   * Records a reply. Returns true only for the reply that answered the question. A check-in button
   * counts by the time of the tap, also when the expiry sweep ran before it was processed. A
   * carry-over button stays usable in the chat after its expiry: `schedule` may still be deferring
   * the question, and only it knows whether the answer still counts (#1818).
   */
  async answer(
    userId: string,
    questionId: string,
    value: string,
    via: "chat" | "web",
    answeredAt: string = this.deps.clock.now().toISOString(),
    context?: PublishedEvent["context"],
  ): Promise<boolean> {
    const record = await this.deps.store.get(questionId);
    if (!record || record.userId !== userId) return false;
    const { question } = record;
    if (!question.options.some((o) => o.value === value)) return false;
    const byTap = isCheckinQuestion(question);
    const now = this.deps.clock.now().getTime();
    const at = byTap ? Math.min(Date.parse(answeredAt), now) : now;
    const lateAllowed = via === "chat" && isCarryOverQuestion(question);
    if (!lateAllowed && at >= Date.parse(question.expiresAt)) return false;
    const from: QuestionState[] = byTap || lateAllowed ? [...OPEN_STATES, "expired"] : OPEN_STATES;
    if (!(await this.deps.store.transition(questionId, from, "answered"))) return false;
    try {
      await this.deps.publish({
        name: "notify.reply_received",
        payload: notifyEvents["notify.reply_received"].parse({
          questionId,
          sourceService: question.sourceService,
          kind: question.kind,
          value,
          answeredAt,
          via,
        }),
        context,
        userId,
      });
    } catch (err) {
      // Release the claim so a later tap can retry the publish.
      await this.deps.store.transition(questionId, ["answered"], question.state);
      throw err;
    }
    try {
      await this.deps.onAnswered?.({
        userId,
        questionId,
        value,
        answeredAt,
        origin: via === "web" ? "web" : (context?.channel ?? "telegram"),
      });
    } catch (err) {
      // The answer is already accepted and announced; a thread write must not undo it.
      this.deps.logError?.(err);
    }
    return true;
  }
}
