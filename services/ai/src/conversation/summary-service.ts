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
  /** How long a user is left alone after even a single message got a refused summary. */
  retryAfterMs: number;
  locale: "vi" | "en";
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

/** Consecutive turns sent to the model in one call. */
interface Batch {
  turns: { id: string; line: string; at: Date }[];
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
  /** When each backed-off user may be tried again; a restart forgets it and tries at once. */
  private readonly retryAt = new Map<string, number>();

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
    if (now.getTime() < (this.retryAt.get(userId) ?? 0)) return false;
    const { conversations } = this.options;
    const turns = await conversations.listActive(userId);
    const trigger = await this.setting(userId, "ai.summary_trigger_messages");
    if (turns.length < trigger) return false;
    const kept = await this.setting(userId, "ai.recent_messages_kept");
    const old = turns.slice(0, Math.max(0, turns.length - kept));
    if (old.length === 0) return false;
    let stored = false;
    let datedAt = 0;
    const queue = this.batches(old);
    for (let batch = queue.shift(); batch; batch = queue.shift()) {
      // Each summary is dated by its last turn, later than the one stored before, so that
      // "newest first" is the order of the conversation.
      const date = Math.max(batch.turns.at(-1)!.at.getTime(), datedAt + 1);
      const outcome = await this.summariseBatch(userId, batch, new Date(date));
      if (outcome === "stored") {
        stored = true;
        datedAt = date;
      }
      if (outcome !== "refused") continue;
      // Less text tends to give a shorter summary: try the halves. One message cannot be split,
      // so wait before trying again, and keep this and the newer turns.
      if (batch.turns.length === 1) {
        this.retryAt.set(userId, now.getTime() + this.options.retryAfterMs);
        break;
      }
      const half = Math.floor(batch.turns.length / 2);
      queue.unshift({ turns: batch.turns.slice(0, half) }, { turns: batch.turns.slice(half) });
    }
    return stored;
  }

  /** Consecutive turns as transcript lines, split so no batch is over `batchMaxChars`. */
  private batches(turns: readonly ConversationTurn[]): Batch[] {
    const max = this.options.batchMaxChars;
    const batches: Batch[] = [];
    let length = 0;
    for (const turn of turns) {
      // A single message over the limit is cut: it could never be sent whole.
      const line = `${turn.role}: ${turn.text.replace(/\s+/g, " ")}`.slice(0, max);
      const item = { id: turn.id, line, at: turn.at };
      const last = batches.at(-1);
      if (last && length + 1 + line.length <= max) {
        last.turns.push(item);
        length += 1 + line.length;
      } else {
        batches.push({ turns: [item] });
        length = line.length;
      }
    }
    return batches;
  }

  private async summariseBatch(
    userId: string,
    batch: Batch,
    datedAt: Date,
  ): Promise<"stored" | "known" | "refused"> {
    const { conversations, memories, provider, locale } = this.options;
    // Old turns are untrusted data: they go in the user channel, never the instructions.
    const response = await provider.complete({
      system: renderMessage(
        { key: "ai.summary.instruction", params: { maxLength: this.options.maxLength } },
        locale,
      ),
      userText: batch.turns.map((t) => t.line).join("\n"),
      locale,
      userId,
    });
    const fact = response.text.trim();
    // Same guards as proposed facts: blank and oversized text is dropped, turns stay.
    if (fact === "" || fact.length > this.options.maxLength) return "refused";
    const known = (await memories.list(userId)).some(
      (r) => r.fact.toLowerCase() === fact.toLowerCase(),
    );
    const ids = batch.turns.map((t) => t.id);
    if (known) {
      // Nothing new to remember; the turns are still covered, so compact them.
      await conversations.compact(userId, ids);
      return "known";
    }
    const row = await memories.add({ userId, fact, source: "summary", createdAt: datedAt });
    await conversations.compact(userId, ids);
    await this.options.publish({
      name: "memory.created",
      payload: aiEvents["memory.created"].parse({ memoryId: row.id }),
    });
    return "stored";
  }
}
