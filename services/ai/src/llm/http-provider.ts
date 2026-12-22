import type { LlmProvider, LlmRequest } from "./provider";

/** A model that does not answer within this counts as unreachable. */
const CALL_TIMEOUT_MS = 30_000;
/** Upper bound of one answer; the Anthropic API requires the field. */
const MAX_ANSWER_TOKENS = 1024;

interface Model {
  provider: string;
  model: string;
  apiKey: string;
}

interface Spec {
  url: (model: string) => string;
  headers: (apiKey: string) => Record<string, string>;
  body: (model: string, request: LlmRequest) => unknown;
  text: (body: unknown) => string;
}

type Part = { type?: string; text?: string };
const joined = (parts: Part[] | undefined) => (parts ?? []).map((p) => p.text ?? "").join("");

const chatCompletions = (url: string): Spec => ({
  url: () => url,
  headers: (key) => ({ authorization: `Bearer ${key}` }),
  body: (model, r) => ({
    model,
    messages: [
      { role: "system", content: r.system },
      { role: "user", content: r.userText },
    ],
  }),
  text: (b) =>
    (b as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? "",
});

const SPECS: Record<string, Spec> = {
  anthropic: {
    url: () => "https://api.anthropic.com/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: (model, r) => ({
      model,
      max_tokens: MAX_ANSWER_TOKENS,
      system: r.system,
      messages: [{ role: "user", content: r.userText }],
    }),
    text: (b) => joined((b as { content?: Part[] }).content),
  },
  openai: chatCompletions("https://api.openai.com/v1/chat/completions"),
  openrouter: chatCompletions("https://openrouter.ai/api/v1/chat/completions"),
  google: {
    url: (model) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: (key) => ({ "x-goog-api-key": key }),
    body: (_model, r) => ({
      systemInstruction: { parts: [{ text: r.system }] },
      contents: [{ role: "user", parts: [{ text: r.userText }] }],
    }),
    text: (b) =>
      joined(
        (b as { candidates?: { content?: { parts?: Part[] } }[] }).candidates?.[0]?.content?.parts,
      ),
  },
};

/**
 * One text answer from the user's provider over `fetch`. It offers no tools. Errors carry the
 * status only, never the key or the reply body.
 */
export function createHttpProvider(target: Model, fetchFn: typeof fetch = fetch): LlmProvider {
  return {
    id: target.provider,
    async complete(request) {
      const spec = SPECS[target.provider];
      if (!spec) throw new Error("provider_unsupported");
      const res = await fetchFn(spec.url(target.model), {
        method: "POST",
        headers: { "content-type": "application/json", ...spec.headers(target.apiKey) },
        body: JSON.stringify(spec.body(target.model, request)),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`llm_call_failed_${res.status}`);
      return { text: spec.text(await res.json()), toolCalls: [] };
    },
  };
}
