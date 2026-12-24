import type { LlmProvider } from "./key-validator";

/** The provider answered the list call with an error status. Carries the status only. */
export class ModelListError extends Error {
  constructor(readonly status: number) {
    super(`model_list_failed_${status}`);
    this.name = "ModelListError";
  }
}

/** Statuses that mean the provider rejects the key itself (Google answers 400 for a bad key). */
const REFUSAL_STATUSES = new Set([400, 401, 403]);

/** True only when the provider rejected the key; any other failure says nothing about it. */
export function isKeyRefusal(error: unknown): boolean {
  return error instanceof ModelListError && REFUSAL_STATUSES.has(error.status);
}

/** A provider that does not answer within this counts as unreachable. */
const LIST_TIMEOUT_MS = 10_000;

/** Port to the provider's model list. A successful list doubles as the test call of the key. */
export interface ModelCatalog {
  /** Resolves with the model ids the key may use; rejects when the provider refuses the key. */
  listModels(provider: LlmProvider, apiKey: string): Promise<string[]>;
}

/**
 * Recognises the provider from the key shape alone. More specific prefixes come first.
 * Returns null when the shape is unknown; `other` (openai-compatible) needs a base URL and is
 * never guessed from a key.
 */
export function detectProvider(apiKey: string): LlmProvider | null {
  const key = apiKey.trim();
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("sk-or-")) return "openrouter";
  if (key.startsWith("AIza")) return "google";
  if (key.startsWith("sk-")) return "openai";
  return null;
}

/** Name hints for a balanced default model per provider; code picks, the user may change it later. */
const PREFERRED: Record<LlmProvider, RegExp> = {
  anthropic: /sonnet/i,
  openai: /^gpt-[\d.]+o?$|^gpt-4o$/i,
  google: /pro/i,
  openrouter: /sonnet|gpt-4o|gemini.*pro/i,
  other: /./,
};

export function pickDefaultModel(provider: LlmProvider, models: string[]): string | null {
  return models.find((m) => PREFERRED[provider].test(m)) ?? models[0] ?? null;
}

/** Models of a list that answer chat; other kinds (speech, images, embeddings) never do. */
const CHAT_MODEL: Record<LlmProvider, RegExp> = {
  anthropic: /^claude/i,
  openai: /^(gpt-|o\d)/i,
  google: /^gemini/i,
  openrouter: PREFERRED.openrouter,
  other: /./,
};
const NOT_CHAT = /audio|realtime|transcribe|tts|image|embed|search|instruct|moderation|live/i;

/** The next suitable model of the same key, or null when the list offers no other. */
export function pickFallbackModel(
  provider: LlmProvider,
  models: string[],
  current: string,
): string | null {
  const others = models.filter(
    (m) => m !== current && CHAT_MODEL[provider].test(m) && !NOT_CHAT.test(m),
  );
  return others.find((m) => PREFERRED[provider].test(m)) ?? others[0] ?? null;
}

type ListSpec = {
  url: string;
  headers: (key: string) => Record<string, string>;
  ids: (b: unknown) => string[];
};

const idsOf =
  (field: string, strip = "") =>
  (body: unknown): string[] => {
    const list = (body as Record<string, unknown> | null)?.[field];
    if (!Array.isArray(list)) return [];
    return list
      .map((m) => (m as { id?: unknown; name?: unknown })?.id ?? (m as { name?: unknown })?.name)
      .filter((v): v is string => typeof v === "string" && v !== "")
      .map((v) => (strip && v.startsWith(strip) ? v.slice(strip.length) : v));
  };

const SPECS: Partial<Record<LlmProvider, ListSpec>> = {
  anthropic: {
    url: "https://api.anthropic.com/v1/models?limit=100",
    headers: (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }),
    ids: idsOf("data"),
  },
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: (k) => ({ authorization: `Bearer ${k}` }),
    ids: idsOf("data"),
  },
  google: {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
    headers: (k) => ({ "x-goog-api-key": k }),
    ids: idsOf("models", "models/"),
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/models",
    headers: (k) => ({ authorization: `Bearer ${k}` }),
    ids: idsOf("data"),
  },
};

/** Real catalog over `fetch`. Errors carry the status only, never the key or the body. */
export function createModelCatalog(fetchFn: typeof fetch = fetch): ModelCatalog {
  return {
    async listModels(provider, apiKey) {
      const spec = SPECS[provider];
      if (!spec) throw new Error("provider_unsupported");
      const res = await fetchFn(spec.url, {
        headers: spec.headers(apiKey),
        // The key never follows a redirect to another host.
        redirect: "error",
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      if (!res.ok) throw new ModelListError(res.status);
      return spec.ids(await res.json());
    },
  };
}
