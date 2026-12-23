import type { AiToolCall } from "@my-wife/contracts";
import { postModel } from "./post-model";
import type { LlmProvider, LlmRequest, LlmTurn } from "./provider";
import { usageTokens } from "./usage-tokens";

/** Time limit of a call when the caller names none. */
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
  calls: (body: unknown) => RawCall[];
}

/** A tool call as a provider states it, before any check. */
interface RawCall {
  tool: unknown;
  args: unknown;
}

type Part = {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  functionCall?: { name?: string; args?: unknown };
};
const joined = (parts: Part[] | undefined) => (parts ?? []).map((p) => p.text ?? "").join("");

/**
 * The history and the current text as the providers take them: no empty messages, the user
 * speaks first and two messages of one side in a row are one.
 */
function turnsOf(r: LlmRequest): LlmTurn[] {
  const turns: LlmTurn[] = [];
  for (const { role, text } of [
    ...(r.history ?? []),
    { role: "user" as const, text: r.userText },
  ]) {
    const last = turns.at(-1);
    if (!text || (!last && role === "assistant")) continue;
    if (last?.role === role) last.text = `${last.text}\n${text}`;
    else turns.push({ role, text });
  }
  return turns;
}

const messagesOf = (r: LlmRequest) => turnsOf(r).map((t) => ({ role: t.role, content: t.text }));

/** Arguments that are not JSON stay empty, so the tool check refuses the call. */
function parsedArguments(raw: string | undefined): unknown {
  try {
    return JSON.parse(raw ?? "");
  } catch {
    return {};
  }
}

type Completion = {
  choices?: {
    message?: {
      content?: string;
      tool_calls?: { function?: { name?: string; arguments?: string } }[];
    };
  }[];
};

const chatCompletions = (url: string): Spec => ({
  url: () => url,
  headers: (key) => ({ authorization: `Bearer ${key}` }),
  body: (model, r) => ({
    model,
    messages: [{ role: "system", content: r.system }, ...messagesOf(r)],
    ...(r.tools?.length ? { tools: r.tools.map((t) => ({ type: "function", function: t })) } : {}),
  }),
  text: (b) => (b as Completion).choices?.[0]?.message?.content ?? "",
  calls: (b) =>
    ((b as Completion).choices?.[0]?.message?.tool_calls ?? []).map((c) => ({
      tool: c.function?.name,
      args: parsedArguments(c.function?.arguments),
    })),
});

const geminiParts = (b: unknown) =>
  (b as { candidates?: { content?: { parts?: Part[] } }[] }).candidates?.[0]?.content?.parts;

const SPECS: Record<string, Spec> = {
  anthropic: {
    url: () => "https://api.anthropic.com/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: (model, r) => ({
      model,
      max_tokens: MAX_ANSWER_TOKENS,
      system: r.system,
      messages: messagesOf(r),
      ...(r.tools?.length
        ? {
            tools: r.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
    }),
    text: (b) => joined((b as { content?: Part[] }).content),
    calls: (b) =>
      ((b as { content?: Part[] }).content ?? [])
        .filter((p) => p.type === "tool_use")
        .map((p) => ({ tool: p.name, args: p.input })),
  },
  openai: chatCompletions("https://api.openai.com/v1/chat/completions"),
  openrouter: chatCompletions("https://openrouter.ai/api/v1/chat/completions"),
  google: {
    url: (model) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: (key) => ({ "x-goog-api-key": key }),
    body: (_model, r) => ({
      systemInstruction: { parts: [{ text: r.system }] },
      contents: turnsOf(r).map((t) => ({
        role: t.role === "assistant" ? "model" : "user",
        parts: [{ text: t.text }],
      })),
      ...(r.tools?.length ? { tools: [{ functionDeclarations: r.tools }] } : {}),
    }),
    text: (b) => joined(geminiParts(b)),
    calls: (b) =>
      (geminiParts(b) ?? []).flatMap((p) =>
        p.functionCall ? [{ tool: p.functionCall.name, args: p.functionCall.args ?? {} }] : [],
      ),
  },
};

/**
 * One answer from the user's provider over `fetch`. Only the tools of the request are offered and
 * only calls to them are returned, as proposals the tool wrapper still validates. Errors carry
 * the status only, never the key or the reply body.
 */
export function createHttpProvider(
  target: Model,
  fetchFn: typeof fetch = fetch,
  options: { timeoutMs?: number; backoffMs?: number } = {},
): LlmProvider {
  return {
    id: target.provider,
    async complete(request) {
      const spec = SPECS[target.provider];
      if (!spec) throw new Error("provider_unsupported");
      const reply = await postModel(fetchFn, {
        url: spec.url(target.model),
        headers: spec.headers(target.apiKey),
        body: spec.body(target.model, request),
        timeoutMs: options.timeoutMs ?? CALL_TIMEOUT_MS,
        backoffMs: options.backoffMs,
      });
      const totalTokens = usageTokens(reply);
      return {
        text: spec.text(reply),
        // Arguments are unchecked here: the tool wrapper validates them against the contracts.
        toolCalls: spec
          .calls(reply)
          .filter((c) => request.tools?.some((t) => t.name === c.tool)) as AiToolCall[],
        ...(totalTokens ? { usage: { totalTokens } } : {}),
      };
    },
  };
}
