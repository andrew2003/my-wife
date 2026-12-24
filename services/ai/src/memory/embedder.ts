/**
 * Embeddings for summary retrieval (spec 30 section 1), only ever on the user's own primary key
 * and provider. A provider without its own embeddings endpoint gets none, and recall then matches
 * words: no text goes to a company the user did not configure, which is also why an OpenRouter key
 * is not used to reach another company's embedding model.
 */
import type { ResolvedKey } from "../keys/key-service";
import { postModel } from "../llm/post-model";
import { usageTokens } from "../llm/usage-tokens";

export interface Embedding {
  /** One vector per text, in the order of the texts. */
  vectors: number[][];
  totalTokens?: number;
}

export interface EmbeddingModel {
  /** Names the vector space: vectors are only compared with others of the same name. */
  model: string;
  embed(texts: readonly string[]): Promise<Embedding>;
}

export interface Embedder {
  /** The embedding model of this user's provider; null when there is none to use. */
  forUser(userId: string): Promise<EmbeddingModel | null>;
}

/** Recall runs before the reply, so a slow provider is given up on early. */
const EMBED_TIMEOUT_MS = 8_000;

interface Spec {
  model: string;
  url: (model: string) => string;
  headers: (apiKey: string) => Record<string, string>;
  body: (model: string, texts: readonly string[]) => unknown;
  vectors: (reply: unknown) => unknown[];
}

const SPECS: Record<string, Spec> = {
  openai: {
    model: "text-embedding-3-small",
    url: () => "https://api.openai.com/v1/embeddings",
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    body: (model, texts) => ({ model, input: texts }),
    vectors: (reply) =>
      [...((reply as { data?: { index: number; embedding: unknown }[] }).data ?? [])]
        .sort((a, b) => a.index - b.index)
        .map((d) => d.embedding),
  },
  google: {
    model: "gemini-embedding-001",
    url: (model) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`,
    headers: (key) => ({ "x-goog-api-key": key }),
    body: (model, texts) => ({
      requests: texts.map((text) => ({
        model: `models/${model}`,
        content: { parts: [{ text }] },
      })),
    }),
    vectors: (reply) =>
      ((reply as { embeddings?: { values: unknown }[] }).embeddings ?? []).map((e) => e.values),
  },
};

const isVector = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.every((n) => Number.isFinite(n));

export interface HttpEmbedderOptions {
  /** The user's primary key. */
  resolveKey: (userId: string) => Promise<ResolvedKey | null>;
  fetchFn?: typeof fetch;
}

export function createHttpEmbedder(o: HttpEmbedderOptions): Embedder {
  return {
    async forUser(userId) {
      const key = await o.resolveKey(userId);
      const spec = key && Object.hasOwn(SPECS, key.provider) ? SPECS[key.provider] : undefined;
      if (!key || !spec) return null;
      return {
        model: `${key.provider}/${spec.model}`,
        async embed(texts) {
          const reply = await postModel(o.fetchFn ?? fetch, {
            url: spec.url(spec.model),
            headers: spec.headers(key.apiKey),
            body: spec.body(spec.model, texts),
            timeoutMs: EMBED_TIMEOUT_MS,
          });
          const vectors = spec.vectors(reply);
          if (vectors.length !== texts.length || !vectors.every(isVector))
            throw new Error("embedding_reply_invalid");
          const totalTokens = usageTokens(reply);
          return { vectors, ...(totalTokens ? { totalTokens } : {}) };
        },
      };
    },
  };
}
