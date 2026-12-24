import { randomUUID } from "node:crypto";
import {
  aiEvents,
  DegradedReasonSchema,
  SETTINGS,
  type Locale,
  type MoodTag,
  type AiToolCall,
  type MessageRef,
} from "@my-wife/contracts";
import {
  type DegradedReason,
  INITIAL_FAILOVER,
  nextFailoverState,
  type FailoverState,
  type ModelSlot,
} from "../fallback";
import { renderMessage } from "../i18n";
import type { LlmProvider, LlmTurn } from "../llm";
import type { ConversationStore } from "../conversation";
import type { MemoryService } from "../memory";
import { buildSystemPrompt } from "./persona";
import { isQuickCapture, resolveDay } from "./capture";
import { captureTools } from "./capture-tools";
import type { ToolExecutor } from "../tools";
import { TokenMeter } from "../usage";
import { wrapUntrusted, type UntrustedSource } from "./untrusted";

const DEFAULT_MAX_CAPTURES = 5;

export interface ChatServiceDeps {
  provider: LlmProvider;
  publish: (event: {
    name:
      | "ai.message_sent"
      | "memory.created"
      | "memory.deleted"
      | "persona.updated"
      | "ai.degraded_entered"
      | "ai.degraded_exited"
      | "ai.token_cap_reached";
    payload: unknown;
  }) => Promise<void>;
  memory?: MemoryService;
  /** The token count shared with every other model call; its own one by default. */
  usage?: TokenMeter;
  /** Where answered turns are recorded for the summary job. */
  conversations?: ConversationStore;
  now?: () => Date;
  newId?: () => string;
  /** Structured warn logger; never receives user text or secrets. */
  warn?: (fields: Record<string, unknown>, message: string) => void;
  /** Second model used after `ai.fallback_after_failures` consecutive primary failures. */
  fallback?: LlmProvider;
  /** Whether this user has a second model; true by default when `fallback` is wired. */
  hasFallback?: (userId: string) => Promise<boolean>;
  /** Runs validated quick-capture proposals (create_task, record_cash_expense) on trusted turns. */
  tools?: ToolExecutor;
  /** Safety cap on captures run for one message; the registry has no key for it yet. */
  maxCapturesPerMessage?: number;
  /** Effective user settings; the failure threshold comes from here. */
  readSettings?: (userId: string) => Promise<Record<string, unknown>>;
}

export interface ChatResult {
  messageId: string;
  reply: MessageRef | { text: string };
  pendingConfirmations: never[];
  degraded: boolean;
}

/** A provider error may carry a `reason`; anything else counts as the provider being down. */
function reasonOf(error: unknown): DegradedReason {
  const parsed = DegradedReasonSchema.safeParse((error as { reason?: unknown } | null)?.reason);
  return parsed.success ? parsed.data : "provider_down";
}

/**
 * The agent loop: persona, memories and recent messages with the user's text to the provider, one
 * reply. On a trusted turn the model may propose the quick-capture tools; code runs them.
 *
 * Failover: after `ai.fallback_after_failures` consecutive primary failures the fallback model
 * answers the next message with the same prompt (same memories) and the user is told once. The
 * primary is still tried first on every message, so it answers again as soon as it works. When
 * no model is left the service is degraded and chat free text points to the inbox and buttons.
 */
export class ChatService {
  private readonly states = new Map<string, FailoverState>();
  /** Last strictness seen per user and the persona version it implies (in memory for now). */
  private readonly usage: TokenMeter;
  private readonly personas = new Map<string, { strictness: number; version: number }>();

  constructor(private readonly deps: ChatServiceDeps) {
    this.usage = deps.usage ?? new TokenMeter(deps);
  }

  /** Current failover state, for the banner signal. */
  statusOf(userId: string): FailoverState {
    return this.states.get(userId) ?? INITIAL_FAILOVER;
  }

  /** Forgets past failures, so that a newly chosen model or key is the one that answers. */
  resetFailover(userId: string): void {
    this.states.delete(userId);
  }

  /**
   * The last `ai.recent_messages_kept` messages. A failure must never cost the user a reply.
   */
  private async history(userId: string): Promise<LlmTurn[]> {
    const def = SETTINGS["ai.recent_messages_kept"];
    try {
      const values = (await this.deps.readSettings?.(userId).catch(() => null)) ?? {};
      const parsed = def.schema.safeParse(values["ai.recent_messages_kept"]);
      const kept = parsed.success ? parsed.data : def.default;
      const turns = (await this.deps.conversations?.listActive(userId, kept)) ?? [];
      return turns.map(({ role, text }) => ({ role, text }));
    } catch (error) {
      this.deps.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "conversation read failed",
      );
      return [];
    }
  }

  /** The second model, when one is wired and this user has one. */
  private async fallbackFor(userId: string): Promise<LlmProvider | undefined> {
    const { fallback, hasFallback } = this.deps;
    if (!fallback || !hasFallback) return fallback;
    return (await hasFallback(userId).catch(() => false)) ? fallback : undefined;
  }

  /** The user's date with its weekday, for the tool descriptions. */
  private async today(userId: string): Promise<string> {
    const at = (this.deps.now ?? (() => new Date()))();
    const timeZone = await this.timeZone(userId);
    const weekday = new Intl.DateTimeFormat("en", { weekday: "long", timeZone }).format(at);
    return `${weekday} ${resolveDay("today", at, timeZone)}`;
  }

  /** Time zone for resolving relative days; registry default when unset or invalid. */
  private async timeZone(userId: string): Promise<string> {
    const def = SETTINGS["calendar.time_zone"];
    try {
      const values = (await this.deps.readSettings?.(userId)) ?? {};
      const parsed = def.schema.safeParse(values["calendar.time_zone"]);
      return parsed.success ? parsed.data : def.default;
    } catch {
      return def.default;
    }
  }

  /**
   * Runs the quick-capture proposals of a trusted turn. The model only proposes: code resolves
   * the day, the executor validates against the contracts and audits, and the confirmation text
   * states what code actually did. Other tools are ignored here.
   */
  private async capture(
    calls: readonly AiToolCall[],
    locale: Locale,
    userId: string,
    at: Date,
  ): Promise<{ lines: string[]; executed: number }> {
    const tools = this.deps.tools;
    if (!tools) return { lines: [], executed: 0 };
    const max = this.deps.maxCapturesPerMessage ?? DEFAULT_MAX_CAPTURES;
    const lines: string[] = [];
    let executed = 0;
    for (const call of calls.filter(isQuickCapture).slice(0, max)) {
      let args: unknown = call.args;
      let dayDropped = false;
      if (call.tool === "create_task") {
        const { day, ...rest } = call.args;
        const resolved = resolveDay(day, at, await this.timeZone(userId));
        dayDropped = !!day && !resolved;
        args = resolved ? { ...rest, day: resolved } : rest;
      }
      const result = await tools.execute(userId, { tool: call.tool, args });
      if (result.status === "ok") executed += 1;
      if (result.status !== "ok") {
        lines.push(renderMessage({ key: "ai.capture.failed", params: {} }, locale));
      } else if (call.tool === "create_task") {
        const a = args as { title: string; day?: string };
        lines.push(
          renderMessage(
            {
              key: a.day
                ? "ai.capture.task_created_day"
                : dayDropped
                  ? "ai.capture.task_created_day_unclear"
                  : "ai.capture.task_created",
              params: { title: a.title, day: a.day ?? "" },
            },
            locale,
          ),
        );
      } else {
        const a = args as { amountVnd: number; note?: string };
        lines.push(
          renderMessage(
            {
              key: "ai.capture.expense_recorded",
              params: { amount: a.amountVnd, note: a.note ?? "" },
            },
            locale,
          ).trim(),
        );
      }
    }
    return { lines, executed };
  }

  private async threshold(userId: string): Promise<number> {
    const def = SETTINGS["ai.fallback_after_failures"];
    try {
      const values = (await this.deps.readSettings?.(userId)) ?? {};
      const parsed = def.schema.safeParse(values["ai.fallback_after_failures"]);
      return parsed.success ? parsed.data : def.default;
    } catch {
      return def.default;
    }
  }

  private async publishDegraded(
    name: "ai.degraded_entered" | "ai.degraded_exited",
    payload: unknown,
  ): Promise<void> {
    try {
      await this.deps.publish({ name, payload: aiEvents[name].parse(payload) });
    } catch (error) {
      this.deps.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "event publish failed",
      );
    }
  }

  /** A memory failure must never cost the user a reply: fall back to no memories. */
  private async recallSafely(userId: string, text: string): Promise<[string[], string[]]> {
    try {
      const memory = this.deps.memory;
      return memory
        ? [await memory.recall(userId), await memory.recallSummaries(userId, text)]
        : [[], []];
    } catch (error) {
      this.deps.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "memory recall failed",
      );
      return [[], []];
    }
  }

  /** The saved settings that hold the persona address lists; empty on any failure. */
  private async personaSettings(userId: string): Promise<Record<string, unknown>> {
    try {
      return (await this.deps.readSettings?.(userId)) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Current strictness (registry default when unset or invalid). A change since the last reply
   * bumps the persona version and announces `persona.updated`; the first sight is the baseline.
   */
  private async strictness(userId: string): Promise<number> {
    const def = SETTINGS["ai.persona_strictness"];
    let value: number = def.default;
    try {
      const values = (await this.deps.readSettings?.(userId)) ?? {};
      const parsed = def.schema.safeParse(values["ai.persona_strictness"]);
      if (parsed.success) value = parsed.data;
    } catch {
      // Keep the default.
    }
    const seen = this.personas.get(userId);
    if (!seen) {
      this.personas.set(userId, { strictness: value, version: 1 });
    } else if (seen.strictness !== value) {
      const next = { strictness: value, version: seen.version + 1 };
      this.personas.set(userId, next);
      try {
        await this.deps.publish({
          name: "persona.updated",
          payload: aiEvents["persona.updated"].parse({ version: next.version }),
        });
      } catch (error) {
        this.deps.warn?.(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "event publish failed",
        );
      }
    }
    return value;
  }

  async handleMessage(text: string, locale: Locale, userId: string): Promise<ChatResult> {
    return this.run(text, locale, userId, null);
  }

  /**
   * An email field or a chat paste: wrapped as data, answered in words only. Whatever tools or
   * memories the model proposes are dropped, and nothing of it is recorded as a user turn.
   */
  async handleUntrusted(
    text: string,
    source: UntrustedSource,
    locale: Locale,
    userId: string,
  ): Promise<ChatResult> {
    return this.run(text, locale, userId, source);
  }

  /**
   * A custom prompt command: the command's name and description join the system context and the
   * rendered template is the user turn. It is the user's own text, so the turn is trusted.
   */
  async handleCommandPrompt(
    command: { name: string; description: string },
    text: string,
    locale: Locale,
    userId: string,
    mood?: MoodTag,
  ): Promise<ChatResult> {
    return this.run(text, locale, userId, null, command, mood);
  }

  private async run(
    text: string,
    locale: Locale,
    userId: string,
    untrusted: UntrustedSource | null,
    command?: { name: string; description: string },
    mood?: MoodTag,
  ): Promise<ChatResult> {
    const messageId = (this.deps.newId ?? randomUUID)();
    if (await this.usage.overCap(userId)) {
      return {
        messageId,
        reply: { key: "ai.chat.token_cap", params: {} },
        pendingConfirmations: [],
        degraded: false,
      };
    }
    const threshold = await this.threshold(userId);
    const strictness = await this.strictness(userId);
    const [memories, summaries] = await this.recallSafely(userId, text);
    const baseSystem = buildSystemPrompt(
      locale,
      memories,
      summaries,
      strictness,
      await this.personaSettings(userId),
    );
    const withCommandContext = command
      ? `${baseSystem}\n${renderMessage({ key: "ai.command.context", params: { name: command.name, description: command.description } }, locale)}`
      : baseSystem;
    const withCommand = mood
      ? `${withCommandContext}\n${renderMessage({ key: "ai.mood.context", params: { mood } }, locale)}`
      : withCommandContext;
    // Untrusted text gets neither the history nor a tool; a mood message gets no tool.
    const offersTools = !!this.deps.tools && !untrusted && !mood;
    const request = {
      system: untrusted
        ? `${withCommand}\n${renderMessage({ key: "ai.untrusted.rule", params: {} }, locale)}`
        : withCommand,
      userText: untrusted ? wrapUntrusted(text, untrusted) : text,
      history: untrusted ? [] : await this.history(userId),
      ...(offersTools ? { tools: captureTools(await this.today(userId)) } : {}),
      locale,
      userId,
    };
    const fallback = await this.fallbackFor(userId);
    const stored = this.statusOf(userId);
    // Without a second model the primary is the one that is tried.
    const before = fallback ? stored : { ...stored, active: "primary" as const };
    // The primary always goes first, so its recovery is noticed on the first success.
    const slots: [ModelSlot, LlmProvider][] = [["primary", this.deps.provider]];
    if (fallback && (before.degraded || before.active === "fallback"))
      slots.push(["fallback", fallback]);
    let state = before;
    let answered: {
      slot: ModelSlot;
      text: string;
      memories: readonly string[];
      toolCalls: readonly AiToolCall[];
    } | null = null;
    for (const [slot, provider] of slots) {
      try {
        const response = await this.usage.meter(provider, { enforce: false }).complete(request);
        state = nextFailoverState(state, slot, true, threshold, { hasFallback: !!fallback });
        if (untrusted && response.toolCalls.length > 0)
          this.deps.warn?.(
            { dropped: response.toolCalls.length, source: untrusted },
            "untrusted content proposed tools; dropped",
          );
        answered = {
          slot,
          text: response.text,
          memories: untrusted || mood ? [] : (response.memories ?? []),
          toolCalls: untrusted || mood ? [] : response.toolCalls,
        };
        break;
      } catch (error) {
        // Plain error handling; nothing from the provider is acted on.
        this.deps.warn?.(
          { provider: provider.id, errorName: error instanceof Error ? error.name : "unknown" },
          "llm provider call failed",
        );
        state = nextFailoverState(state, slot, false, threshold, {
          hasFallback: !!fallback,
          reason: reasonOf(error),
        });
      }
    }
    this.states.set(userId, state);
    if (!before.degraded && state.degraded && state.reason)
      await this.publishDegraded("ai.degraded_entered", { reason: state.reason });
    if (before.degraded && !state.degraded) await this.publishDegraded("ai.degraded_exited", {});
    if (!answered) {
      const key = state.degraded ? "ai.chat.degraded" : "ai.chat.error";
      return {
        messageId,
        reply: { key, params: {} },
        pendingConfirmations: [],
        degraded: true,
      };
    }
    const proposals = answered.memories;
    const captured = untrusted
      ? { lines: [] as string[], executed: 0 }
      : await this.capture(
          answered.toolCalls,
          locale,
          userId,
          (this.deps.now ?? (() => new Date()))(),
        );
    // A model that only proposes a tool says nothing itself: the reply is what code did.
    const said =
      [answered.text.trim(), captured.lines.join("\n")].filter(Boolean).join("\n\n") ||
      renderMessage({ key: "ai.chat.error", params: {} }, locale);
    let replyText = said;
    if (answered.slot === "fallback" && !state.notified) {
      const notice = renderMessage({ key: "ai.chat.fallback_notice", params: {} }, locale);
      replyText = `${notice}\n\n${said}`;
      this.states.set(userId, { ...state, notified: true });
    }
    await this.deps.publish({
      name: "ai.message_sent",
      payload: aiEvents["ai.message_sent"].parse({ messageId, toolCalls: captured.executed }),
    });
    if (untrusted) {
      return { messageId, reply: { text: replyText }, pendingConfirmations: [], degraded: false };
    }
    try {
      const at = (this.deps.now ?? (() => new Date()))();
      await this.deps.conversations?.append({
        userId,
        role: "user",
        text,
        at,
        ...(mood ? { mood } : {}),
      });
      await this.deps.conversations?.append({ userId, role: "assistant", text: said, at });
    } catch (error) {
      this.deps.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "conversation record failed",
      );
    }
    // The turn has ended: code validates and stores the proposed facts.
    try {
      await this.deps.memory?.endTurn(
        userId,
        text,
        proposals,
        (this.deps.now ?? (() => new Date()))(),
      );
    } catch (error) {
      this.deps.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "memory write failed",
      );
    }
    return { messageId, reply: { text: replyText }, pendingConfirmations: [], degraded: false };
  }
}
