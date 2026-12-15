# ADR 0043: companion remark request and response schemas

Status: accepted (2026-12-16). Implements issue #787 (gap G-C1 in `docs/web-data-map.md`, companion panel).

## Context

`POST /api/ai/remarks` (gateway to `ai` `POST /remarks`) had no schema in `packages/contracts`. The `ai` service validated the body by hand and the web declared the response locally, so the route-contract test could not check it.

## Decision

Add to `packages/contracts/src/ai/api.ts`:

- `RemarkRequestSchema`: `screen` (matches `REMARK_SCREEN_PATTERN`, `^[a-z][a-z0-9_-]{0,63}$`), `facts` (record of string or number), optional `locale` (`vi` or `en`).
- `RemarkResponseSchema`: `{ ok: true, data: { text: non-empty string, source: "model" | "fallback" } }`.

`services/ai` validates the request with the schema and the web parses the reply with it. The error reply stays `400 { ok: false, error: "invalid_request" }`.

## Consequences

- Additive for contracts. One behaviour detail: an unknown `locale` value now gives 400 instead of silently using the default locale. The web only sends `vi` or `en`.
- The number check, fallback and cache of remarks are unchanged.
