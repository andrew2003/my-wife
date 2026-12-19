# ADR 0122: Memory editor routes

Status: accepted (2026-12-19). MW-522, backlog B-113. Spec: `docs/spec/30-ai.md` (structured memory); owner decisions Q-BU, Q-BV and L-13 in `docs/decisions.md`.

## Context

The user can view, edit and delete memories in the web app, but `ai` only had `DELETE /memories/:id`, with no response schema, and kept memories in process memory, so they were lost on a restart.

## Decision

Contract (additive only), in `packages/contracts/src/ai/api.ts`:

- `ListMemoriesResponseSchema`: `data.memories[]` (`MemorySchema`) and `data.limits.maxFactLength`.
- `UpdateMemoryRequestSchema` (`fact`) and `UpdateMemoryResponseSchema` (`data.memory`).
- `DeleteMemoryResponseSchema`.
- Error codes: `ApiErrorSchema.code` is a free string, so the contract does not enumerate them. By convention (documented here and in the schema comments) the routes use `ai.memory_blank` and `ai.memory_too_long` (400), `ai.memory_duplicate` (409), `ai.memory_not_found` (404) and `ai.invalid_request` (400, body is not `{ fact: string }`). No error enum is added to the contract.
- `MemorySchema` is unchanged: an edit sets `source` to `user_edit` and keeps `createdAt`; no field is added.

Services:

- `GET /memories` returns confirmed facts only (no `model_proposal`, no `summary`), newest first. `limits.maxFactLength` is the service limit already used for proposals (`AI_MEMORY_MAX_FACT_LENGTH`, default 300); it is not hard-coded in the route.
- `PUT /memories/:id` trims the text and refuses blank, too long and duplicate (case-insensitive, another confirmed fact) values. It publishes `memory.updated`.
- `DELETE /memories/:id` keeps publishing `memory.deleted`; its error body now uses `ApiErrorSchema`.
- There is no Add route: new memories come from chat. The editor shows no proposals and no summaries.
- Persistence: table `ai.memory` (migration `0001_memory.sql`) with row-level security like `ai.llm_key`, behind the same `MemoryStore` port; `main.ts` uses it, tests keep the in-memory store.

## Consequences

Gateway route-contract test lists the three routes with their schemas. Memories survive a restart. The dev runner keeps in-memory memories until it opens the stores.
