# ADR 0124: Push unsubscribe request schema in contracts

Status: accepted (2026-12-19). MW-525, backlog B-116.

## Context

`DELETE /push/subscriptions` parsed a schema local to `notify`, so the route-contract test could not check the request the web sends.

## Decision

- Add `UnsubscribeSchema` (`{ endpoint }`, a URL) to `packages/contracts`, next to `PushSubscriptionRequestSchema`; `notify` imports it.
- The route is unchanged: 204 with no body on success, so it has no response schema.
