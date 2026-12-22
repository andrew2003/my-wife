# ADR 0138: `fetch` adapters for the LLM providers

Status: accepted (2026-12-22). #1423.

## Context

Spec 30 section 1 says each user's key is used via the Vercel AI SDK. No real provider adapter existed, so the handover test behind `/model` could not run. The test needs one text answer per question, with no tools, streaming or embeddings.

## Decision

`ai` calls the candidate model through a small adapter over `fetch` for each of Anthropic, OpenAI, Google and OpenRouter (`services/ai/src/llm/http-provider.ts`), behind the existing `LlmProvider` port. This replaces the Vercel AI SDK for the handover test only.

## Consequences

- No new dependencies, and the same approach as the model list calls. Errors carry the HTTP status only, never the key or the reply body.
- Each provider's request and reply shape is maintained here, and is tested only against faked HTTP.
- Chat still uses its current provider. When real chat adapters are built (tools, token usage), the SDK is to be reconsidered; the port lets it replace these adapters without other changes.
