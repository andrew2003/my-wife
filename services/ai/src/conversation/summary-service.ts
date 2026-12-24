import { aiEvents, SETTINGS } from "@my-wife/contracts";
import { renderMessage } from "../i18n";
import type { LlmProvider } from "../llm";
import type { MemoryStore } from "../memory";
import type { ConversationStore, ConversationTurn } from "./conversation-store";

export interface SummaryServiceOptions {
  conversations: ConversationStore;
  memories: MemoryStore;
  provider: LlmProvider;
  publish: (event: { name: "memory.created"; payload: unknown }) => Promise<void>;
  readSettings: (userId: string) => Promise<Record<string, unknown>>;
  /** Longest accepted summary text; longer ones are dropped and the turns are kept. */
  maxLength: number;
  /** Longest transcript one model call gets; a longer backlog is summarised in several calls. */
  batchMaxChars: number;
  locale: "vi" | "en";
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

type SummarySetting = "ai.summary_trigger_messages" | "ai.recent_messages_kept";

/**
 * Summarises long conversations: when a user has at least `ai.summary_trigger_messages` active
 * turns, all but the last `ai.recent_messages_kept` are summarised, one `summary` memory per batch
 * of at most `batchMaxChars`, and compacted. The model only proposes the summary text; turns are
 * removed only after it is stored, so a later batch that fails leaves the earlier ones done.
 */
export class SummaryService {
  private running: Promise<number> | undefined;

  constructor(private readonly options: SummaryServiceOptions) {}

  private async setting(userId: string, key: SummarySetting): Promise<number> {
    const def = SETTINGS[key];
    try {
      const parsed = def.schema.safeParse((await this.options.readSettings(userId))[key]);
      return parsed.success ? parsed.data : def.default;
    } catch {
      return def.default;
    }
  }

  /** Runs the job for every user; returns how many conversations were summarised. */
  run(now: Date): Promise<number> {
    // A second caller joins the run in progress, so no turn is summarised twice.
    this.running ??= this.sweep(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async sweep(now: Date): Promise<number> {
    let done = 0;
    for (const userId of await this.options.conversations.usersWithTurns()) {
      try {
        if (await this.summarise(userId, now)) done += 1;
      } catch (error) {
        this.options.warn?.(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "conversation summary failed",
        );
      }
    }
    return done;
  }

  private async summarise(userId: string, now: Date): Promise<boolean> {
    const { conversations } = this.options;
    const turns = await conversations.listActive(userId);
    const trigger = await this.setting(userId, "ai.summary_trigger_messages");
    if (turns.length < trigger) return false;
    const kept = await this.setting(userId, "ai.recent_messages_kept");
    const old = turns.slice(0, Math.max(0, turns.length - kept));
    if (old.length === 0) return false;
    let stored = false;
    for (const batch of this.batches(old)) {
      const outcome = await this.summariseBatch(userId, batch, now);
      // The model's text was refused: keep this and the newer turns for the next run.
      if (outcome === "refused") break;
      if (outcome === "stored") stored = true;
    }
    return stored;
  }

  /** Consecutive turns as transcript lines, split so no batch is over `batchMaxChars`. */
  private batches(turns: readonly ConversationTurn[]): { ids: string[]; transcript: string }[] {
    const max = this.options.batchMaxChars;
    const batches: { ids: string[]; transcript: string }[] = [];
    for (const turn of turns) {
      // A single message over the limit is cut: it could never be sent whole.
      const line = `${turn.role}: ${turn.text.replace(/\s+/g, " ")}`.slice(0, max);
      const last = batches.at(-1);
      if (last && last.transcript.length + 1 + line.length <= max) {
        last.ids.push(turn.id);
        last.transcript += `\n${line}`;
      } else batches.push({ ids: [turn.id], transcript: line });
    }
    return batches;
  }

  private async summariseBatch(
    userId: string,
    batch: { ids: string[]; transcript: string },
    now: Date,
  ): Promise<"stored" | "known" | "refused"> {
    const { conversations, memories, provider, locale } = this.options;
    // Old turns are untrusted data: they go in the user channel, never the instructions.
    const response = await provider.complete({
      system: renderMessage({ key: "ai.summary.instruction", params: {} }, locale),
      userText: batch.transcript,
      locale,
      userId,
    });
    const fact = response.text.trim();
    // Same guards as proposed facts: blank and oversized text is dropped, turns stay.
    if (fact === "" || fact.length > this.options.maxLength) return "refused";
    const known = (await memories.list(userId)).some(
      (r) => r.fact.toLowerCase() === fact.toLowerCase(),
    );
    if (known) {
      // Nothing new to remember; the turns are still covered, so compact them.
      await conversations.compact(userId, batch.ids);
      return "known";
    }
    const row = await memories.add({ userId, fact, source: "summary", createdAt: now });
    await conversations.compact(userId, batch.ids);
    await this.options.publish({
      name: "memory.created",
      payload: aiEvents["memory.created"].parse({ memoryId: row.id }),
    });
    return "stored";
  }
}
