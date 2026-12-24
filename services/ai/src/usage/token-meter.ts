import { aiEvents, SETTINGS } from "@my-wife/contracts";
import type { LlmProvider } from "../llm/provider";
import type { Embedder } from "../memory/embedder";
import { dayKeyOf, estimateTokens, TokenUsageStore } from "./token-usage";

export interface TokenMeterDeps {
  readSettings?: (userId: string) => Promise<Record<string, unknown>>;
  publish: (event: {
    name: "ai.token_cap_reached";
    userId?: string;
    payload: unknown;
  }) => Promise<void>;
  now?: () => Date;
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

/** A call that was not made because the user's daily token cap is reached. */
export class TokenCapError extends Error {
  readonly reason = "token_cap";
  constructor() {
    super("token_cap");
    this.name = "TokenCapError";
  }
}

/**
 * The one count of the tokens each user spends per local day, shared by every model call, and the
 * `ai.daily_token_cap` check against it.
 */
export class TokenMeter {
  private readonly usage = new TokenUsageStore();

  constructor(private readonly deps: TokenMeterDeps) {}

  private async setting<K extends "ai.daily_token_cap" | "calendar.time_zone">(
    userId: string,
    key: K,
  ): Promise<(typeof SETTINGS)[K]["default"]> {
    const def = SETTINGS[key];
    try {
      const values = (await this.deps.readSettings?.(userId)) ?? {};
      const parsed = def.schema.safeParse(values[key]);
      return (parsed.success ? parsed.data : def.default) as (typeof SETTINGS)[K]["default"];
    } catch {
      return def.default;
    }
  }

  private async today(userId: string): Promise<string> {
    const at = (this.deps.now ?? (() => new Date()))();
    return dayKeyOf(at, await this.setting(userId, "calendar.time_zone"));
  }

  /** True once the day's total is at the cap; the first refusal of a day is announced. */
  async overCap(userId: string): Promise<boolean> {
    const cap = await this.setting(userId, "ai.daily_token_cap");
    const day = await this.today(userId);
    if (this.usage.usedOn(userId, day) < cap) return false;
    if (this.usage.markAnnounced(userId, day)) {
      try {
        await this.deps.publish({
          name: "ai.token_cap_reached",
          userId,
          payload: aiEvents["ai.token_cap_reached"].parse({ day, cap }),
        });
      } catch (error) {
        this.deps.warn?.(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "event publish failed",
        );
      }
    }
    return true;
  }

  async record(userId: string, tokens: number): Promise<void> {
    this.usage.add(userId, await this.today(userId), tokens);
  }

  /** The same count and cap for embeddings: none are offered to a user over the cap. */
  meterEmbedder(embedder: Embedder): Embedder {
    return {
      forUser: async (userId) => {
        if (await this.overCap(userId)) return null;
        const model = await embedder.forUser(userId);
        return (
          model && {
            model: model.model,
            embed: async (texts) => {
              const result = await model.embed(texts);
              await this.record(userId, result.totalTokens ?? estimateTokens(...texts));
              return result;
            },
          }
        );
      },
    };
  }

  /**
   * Counts every successful call of the provider and, unless `enforce` is false, refuses a call
   * over the cap with `TokenCapError`. A request that names no user is passed through.
   */
  meter(provider: LlmProvider, { enforce = true } = {}): LlmProvider {
    return {
      id: provider.id,
      complete: async (request) => {
        const { userId } = request;
        if (!userId) return provider.complete(request);
        if (enforce && (await this.overCap(userId))) throw new TokenCapError();
        const response = await provider.complete(request);
        await this.record(
          userId,
          response.usage?.totalTokens ??
            estimateTokens(
              request.system,
              ...(request.history ?? []).map((turn) => turn.text),
              request.userText,
              response.text,
            ),
        );
        return response;
      },
    };
  }
}
