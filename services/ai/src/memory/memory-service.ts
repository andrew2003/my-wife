import { aiEvents } from "@my-wife/contracts";
import type { Embedder } from "./embedder";
import type { MemoryRecord, MemoryStore } from "./memory-store";
import { extractExplicitFact, rememberTriggers } from "./triggers";
import { rankByWords } from "./word-rank";

/** Summaries embedded in one request beside the message: providers accept 100 texts at once. */
const EMBED_BACKLOG_PER_CALL = 99;
/** Longest part of a message that is embedded; embedding models have a small input limit. */
const MAX_QUERY_CHARS = 8_000;
/** Pause after a failed embedding call; it doubles with each further failure, up to the maximum. */
const EMBED_BACKOFF_MS = 60_000;
const EMBED_BACKOFF_MAX_MS = 60 * 60_000;

interface EmbedState {
  /** Failures in a row. */
  failures: number;
  retryAt: number;
  /** Summaries sent beside the message; halved by a failure (a large request may time out), doubled by a success. */
  batchSize: number;
}

export interface MemoryServiceOptions {
  store: MemoryStore;
  publish: (event: {
    name: "memory.created" | "memory.updated" | "memory.deleted";
    payload: unknown;
  }) => Promise<void>;
  /** Max memories placed in the context for this user (`ai.memory_retrieval_top_k`). */
  topK: (userId: string) => Promise<number>;
  /** Service guards on a proposed fact; code decides, the LLM only proposes. */
  maxFactLength: number;
  maxPerTurn: number;
  /** Semantic retrieval of summaries; without one they are matched by words. */
  embedder?: Embedder;
  now?: () => Date;
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

/** Service limits with no setting key yet; defaults are named here, never inside the logic. */
export const DEFAULT_MEMORY_LIMITS = {
  maxFactLength: 300,
  maxPerTurn: 3,
  maxSummaryLength: 1500,
} as const;

/** Longest accepted conversation summary (`AI_SUMMARY_MAX_LENGTH`, no registry key yet). */
export function loadSummaryMaxLength(env: Record<string, string | undefined> = process.env) {
  const n = Number(env.AI_SUMMARY_MAX_LENGTH);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MEMORY_LIMITS.maxSummaryLength;
}

/** Reads the limits from the environment, falling back to the named defaults. */
export function loadMemoryLimits(env: Record<string, string | undefined> = process.env) {
  const read = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    maxFactLength: read(env.AI_MEMORY_MAX_FACT_LENGTH, DEFAULT_MEMORY_LIMITS.maxFactLength),
    maxPerTurn: read(env.AI_MEMORY_MAX_PER_TURN, DEFAULT_MEMORY_LIMITS.maxPerTurn),
  };
}

export class MemoryService {
  /** By user and embedding model, so another provider is tried at once. */
  private readonly embedStates = new Map<string, EmbedState>();

  constructor(private readonly options: MemoryServiceOptions) {}

  /** Confirmed memories for the next context, newest first, at most top-k. */
  async recall(userId: string): Promise<string[]> {
    const rows = (await this.options.store.list(userId)).filter(
      (r) => r.source !== "model_proposal" && r.source !== "summary",
    );
    return rows.slice(0, await this.options.topK(userId)).map((r) => r.fact);
  }

  /**
   * The conversation summaries that relate most to `query`, at most top-k, the newest among equals.
   * They are model text, so they have no fact-level authority: the prompt lists them in a separate
   * informational block.
   */
  async recallSummaries(userId: string, query: string): Promise<string[]> {
    const rows = (await this.options.store.list(userId)).filter((r) => r.source === "summary");
    const topK = await this.options.topK(userId);
    // All of them fit, so nothing has to be ranked or sent to be embedded.
    if (rows.length <= topK) return rows.map((r) => r.fact);
    const ranked =
      (await this.rankByMeaning(userId, rows, query)) ?? rankByWords(rows, (r) => r.fact, query);
    return ranked.slice(0, topK).map((r) => r.fact);
  }

  /**
   * Ranks by vector distance, embedding summaries that have no vector yet on the way. Null when
   * that is not possible: no model, a failed or recently failed call, or a backlog that one call
   * did not finish.
   */
  private async rankByMeaning(
    userId: string,
    rows: readonly MemoryRecord[],
    query: string,
  ): Promise<MemoryRecord[] | null> {
    const { embedder, store } = this.options;
    try {
      const model = await embedder?.forUser(userId);
      if (!model || !query.trim()) return null;
      const stateKey = JSON.stringify([userId, model.model]);
      const state = this.embedStates.get(stateKey);
      const now = (this.options.now?.() ?? new Date()).getTime();
      if (state && now < state.retryAt) return null;
      const batchSize = state?.batchSize ?? EMBED_BACKLOG_PER_CALL;
      const known = await store.embedded(userId, model.model);
      const missing = rows.filter((r) => !known.has(r.id));
      const batch = missing.slice(0, batchSize);
      const { vectors } = await model
        .embed([query.slice(0, MAX_QUERY_CHARS), ...batch.map((r) => r.fact)])
        .catch((error: unknown) => {
          const failures = (state?.failures ?? 0) + 1;
          const wait = Math.min(EMBED_BACKOFF_MS * 2 ** (failures - 1), EMBED_BACKOFF_MAX_MS);
          this.embedStates.set(stateKey, {
            failures,
            retryAt: now + wait,
            batchSize: Math.max(1, Math.floor(batchSize / 2)),
          });
          throw error;
        });
      if (state) {
        const grown = Math.min(EMBED_BACKLOG_PER_CALL, batchSize * 2);
        this.embedStates.set(stateKey, { failures: 0, retryAt: 0, batchSize: grown });
      }
      await store.saveEmbeddings(
        userId,
        model.model,
        batch.map((r, i) => ({ memoryId: r.id, vector: vectors[i + 1]! })),
      );
      if (missing.length > batch.length) return null;
      const byId = new Map(rows.map((r) => [r.id, r]));
      const nearest = await store.nearest(userId, model.model, vectors[0]!);
      return nearest.flatMap((id) => byId.get(id) ?? []);
    } catch (error) {
      this.options.warn?.(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "semantic recall failed",
      );
      return null;
    }
  }

  /** Confirmed facts for the memory editor, newest first. */
  async listConfirmed(userId: string): Promise<MemoryRecord[]> {
    return (await this.options.store.list(userId)).filter(
      (r) => r.source !== "model_proposal" && r.source !== "summary",
    );
  }

  /** The longest fact the editor accepts. */
  get maxFactLength(): number {
    return this.options.maxFactLength;
  }

  /**
   * The user edits one confirmed fact: source becomes `user_edit`, `createdAt` stays. Blank,
   * oversized and duplicate (another confirmed fact) texts are refused.
   */
  async edit(
    userId: string,
    memoryId: string,
    text: string,
  ): Promise<
    | { ok: true; memory: MemoryRecord }
    | { ok: false; code: "blank" | "too_long" | "duplicate" | "not_found" }
  > {
    const rows = await this.listConfirmed(userId);
    if (!rows.some((r) => r.id === memoryId)) return { ok: false, code: "not_found" };
    const fact = text.trim();
    if (fact.length === 0) return { ok: false, code: "blank" };
    if (fact.length > this.options.maxFactLength) return { ok: false, code: "too_long" };
    if (rows.some((r) => r.id !== memoryId && r.fact.toLowerCase() === fact.toLowerCase()))
      return { ok: false, code: "duplicate" };
    const memory = await this.options.store.update(userId, memoryId, {
      fact,
      source: "user_edit",
    });
    if (!memory) return { ok: false, code: "not_found" };
    await this.options.publish({
      name: "memory.updated",
      payload: aiEvents["memory.updated"].parse({ memoryId }),
    });
    return { ok: true, memory };
  }

  /** Deletes one of the user's memories and announces it; false when there is none. */
  async delete(userId: string, memoryId: string): Promise<boolean> {
    if (!(await this.options.store.remove(userId, memoryId))) return false;
    await this.options.publish({
      name: "memory.deleted",
      payload: aiEvents["memory.deleted"].parse({ memoryId }),
    });
    return true;
  }

  /**
   * When the turn ends: an explicit "remember ..." request of the user is stored as `user_answer`
   * and announced; model proposals are stored as pending `model_proposal` rows, silently.
   * Blank, oversized and duplicate facts are dropped.
   */
  async endTurn(
    userId: string,
    userText: string,
    proposals: readonly string[],
    now: Date,
  ): Promise<void> {
    const rows = await this.options.store.list(userId);
    const known = new Set(rows.map((r) => r.fact.toLowerCase()));
    // A pending proposal never blocks the user's own explicit request.
    const confirmed = new Set(
      rows.filter((r) => r.source !== "model_proposal").map((r) => r.fact.toLowerCase()),
    );
    const explicit = extractExplicitFact(userText, rememberTriggers());
    if (explicit !== null && this.accept(explicit, confirmed)) {
      known.add(explicit.toLowerCase());
      await this.store(userId, explicit, now);
    }
    let pending = 0;
    for (const proposal of proposals) {
      if (pending >= this.options.maxPerTurn) break;
      const fact = proposal.trim();
      if (!this.accept(fact, known)) continue;
      await this.options.store.add({ userId, fact, source: "model_proposal", createdAt: now });
      pending += 1;
    }
  }

  /**
   * Stores a fact the user explicitly asked to remember (`/remember`) as `user_answer` and
   * announces it. False when it is blank, too long or already known.
   */
  async remember(userId: string, text: string, now: Date): Promise<boolean> {
    const fact = text.trim();
    const rows = await this.options.store.list(userId);
    const confirmed = new Set(
      rows.filter((r) => r.source !== "model_proposal").map((r) => r.fact.toLowerCase()),
    );
    if (!this.accept(fact, confirmed)) return false;
    await this.store(userId, fact, now);
    return true;
  }

  /** The user's confirmed facts that contain `text`, case-insensitively, for `/forget`. */
  async findByText(userId: string, text: string): Promise<{ id: string; fact: string }[]> {
    const needle = text.trim().toLowerCase();
    if (needle.length === 0) return [];
    return (await this.options.store.list(userId))
      .filter((r) => r.source !== "model_proposal" && r.source !== "summary")
      .filter((r) => r.fact.toLowerCase().includes(needle))
      .map((r) => ({ id: r.id, fact: r.fact }));
  }

  private async store(userId: string, fact: string, now: Date): Promise<void> {
    const row = await this.options.store.add({
      userId,
      fact,
      source: "user_answer",
      createdAt: now,
    });
    await this.options.publish({
      name: "memory.created",
      payload: aiEvents["memory.created"].parse({ memoryId: row.id }),
    });
  }

  private accept(fact: string, known: Set<string>): boolean {
    if (fact.length === 0 || fact.length > this.options.maxFactLength) return false;
    if (known.has(fact.toLowerCase())) return false;
    known.add(fact.toLowerCase());
    return true;
  }
}
