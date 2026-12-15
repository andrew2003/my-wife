import type { LlmProvider } from "./key-validator";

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
      const res = await fetchFn(spec.url, { headers: spec.headers(apiKey) });
      if (!res.ok) throw new Error(`model_list_failed_${res.status}`);
      return spec.ids(await res.json());
    },
  };
}
