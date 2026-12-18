# ADR 0090: A route reads one cycle of the user, also a closed one

Status: accepted (2026-12-18). #1107, refs #1081.

## Context

`rules` read only the cycle in force (`GET /budget/overview`). An `overspend.detected` event for a cycle that a later one replaced could not be resolved: the handler threw, the event was redelivered up to the redelivery limit and then went to `RULES_EVENTS_DEAD`, so the penalty was lost without a ledger entry.

## Decision

- New internal route `GET /budget/cycles/:cycleId` (header `x-user-id`). It answers `BudgetCycleReadResponse`: the cycle, and per category the category, the spent amount of the whole cycle (net of refunds) and the remaining limit of the cycle (`cycleRemainingVnd`, negative when overspent).
- It serves the cycle in force and every earlier cycle kept in `pastCycles`. A cycle that is not the user's answers 404 `budget.cycle_not_found`; no user header answers 401.
- `rules` uses the overview while the cycle is the one in force (unchanged). For another cycle it reads this route; the unspent limit of a `want` category in a closed cycle is its `cycleRemainingVnd`, since no week is current any more.
- An unknown cycle can never become known by retrying, so `rules` answers it with 400 `rules.cycle_not_found` and the consumer sets the event aside at once with reason `cycle_not_found`. Any other failure (budget down, 5xx) keeps the event queued and retried as before.

## Consequences

The route is not routed by the gateway. The replay of the dead-letter stream is described in `docs/dead-letter-replay.md`.
