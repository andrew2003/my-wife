# ADR 0120: Command suggestions route

Status: accepted (2026-12-19). MW-515, backlog B-106. Spec: `docs/web-data-map.md` (Messages).

## Context

`GET /api/notify/commands/suggest` was coded but mounted only when `commandSource` was passed, which no entry point did, so it answered 404. It had no response schema. ADR 0016 lists `/appeal [fault]`, but ai has no such command.

## Decision

Contract (additive): `CommandSuggestionSchema`, `CommandSuggestResponseSchema` (suggest response) and `ListCommandDefinitionsResponseSchema` (the internal ai route below).

Services:

- ai serves `GET /commands/definitions`: the calling user's registry (built-ins with overrides, then custom commands) as `CommandDefinition[]`.
- notify gets its `commandSource` from that route over internal REST (`createAiCommandSource`), wired in `main.ts` and in the dev runner. When ai does not answer, the source returns an empty list, so the input shows no suggestions instead of an error.
- `/appeal` is not added: ADR 0025 removed appeals from `rules` and a test pins `/appeal` as an unknown command. The suggestion list therefore has no `/appeal`; the web artboard sample must not show it.

## Consequences

The gateway route-contract test validates the suggest response. The suggestion list is every enabled command in registry order; the web filters and caps it.
