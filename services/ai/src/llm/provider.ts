import type { AiToolCall, Locale } from "@my-wife/contracts";

/** One earlier message of the conversation. It is data, like the current user text. */
export interface LlmTurn {
  role: "user" | "assistant";
  text: string;
}

/** A tool the model may propose; `parameters` is the JSON schema of its arguments. */
export interface LlmTool {
  name: AiToolCall["tool"];
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  /** Persona and rules; the only instruction channel. */
  system: string;
  /** The user message, passed as data. */
  userText: string;
  locale: Locale;
  /** Recent messages before `userText`, oldest first. */
  history?: readonly LlmTurn[];
  /** The tools this turn offers; none by default. */
  tools?: readonly LlmTool[];
  /** Whose turn it is: their own key and model answer it. */
  userId?: string;
}

export interface LlmResponse {
  /** Reply in the persona voice. */
  text: string;
  /** Proposals only; code validates and decides. */
  toolCalls: AiToolCall[];
  /** Stable facts the model proposes to remember; code validates and stores them. */
  memories?: string[];
  /** Tokens the call used, when the provider reports them; otherwise code estimates. */
  usage?: { totalTokens: number };
}

/** One interface for every provider. Real providers arrive in M4 (MW-125). */
export interface LlmProvider {
  readonly id: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}
