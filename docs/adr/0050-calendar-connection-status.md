# ADR 0050: calendar provider connection status

Status: accepted (2026-12-16). Implements issue #807 (gap B-45 in `docs/web-data-map.md`).

## Context

The schedule screen shows one chip per calendar provider ("Google Calendar · synced HH:MM", "Apple Calendar · not connected") and a per-provider state in the block details card. `GET /sync/calendar/status` returned only the last run result of providers that had run, so a provider that never ran (or is not connected) was missing, and the shape had no contract schema.

## Decision

Add to `packages/contracts/src/sync/api.ts`: `CalendarProviderStatusSchema` (`connected`, `lastSyncedAt` UTC or null, `lastResult` `ok` | `failed` | null) and `CalendarStatusResponseSchema` (`okOrError` of one entry per value of `CalendarProviderSchema`, so `google` and `apple` are always present).

`GET /sync/calendar/status` now returns that shape. `connected` comes from a new optional coordinator port `connected(userId, provider)` (Google: a linked calendar target; Apple: stored credentials); without the port a provider reads as not connected. `lastSyncedAt` and `lastResult` come from the provider's last run. The response carries no tokens, credentials or error text. The gateway already forwards `/api/sync/calendar/status`; a route-contract test now parses the response with the schema.

## Consequences

- Breaking for the old service-local shape (`{provider: {ok, at, error}}`); no web code read it.
- Not done here: wiring real `connected` sources and the sync service into `apps/dev-runner`, so the demo seed (Google connected, Apple not) needs a follow-up.
