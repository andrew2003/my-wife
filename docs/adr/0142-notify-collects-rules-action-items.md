# ADR 0142: notify collects the rules action items and its open questions

Status: accepted (2026-12-23). Amends ADR 0032, decision 3 and its consequence that the push is the only write path. Implements part of issue #1411.

## Context

Under ADR 0032 each owning service pushes its complete set to `PUT /action-items`. Only `schedule` and `sync` do. The facts behind `penalty_due` and `fault_pending_reason` can already be read from `rules` over existing routes, and `question_open` is notify's own state.

## Decision

1. `notify` pulls the two `rules` kinds from `GET /penalties` and `GET /faults?status=pending_reason` and replaces the set of owner `rules` with the result. It builds the set of owner `notify` (`question_open`) from its own questions.
2. `rules` must not push: a `PUT /action-items` with `ownerService` `rules` would be overwritten by the next collection. If `rules` starts pushing, the pull is removed in the same change. The other owners keep pushing as in ADR 0032.
3. A user's items are collected when they are read (`GET /action-items`) and just before an action-item digest of that user is due. There is no periodic collection. The digest covers active accounts and users with stored items.
4. Both `rules` reads must succeed, else the stored set stays. A reader or a digest waits a limited time for a collection and then uses what is stored.

## Consequences

- An item that opens between two reads and two digests is stored only at the next of them. Its `openedAt` is then that time, unless the fact carries its own time (a fault does, a penalty and a question do not). Since #1549 the opened time of a penalty comes from its `penalty.issued` event.
- A digest sent after a collection that failed or took too long reflects the last stored set.
- The demo dev runner does not collect; it keeps its seeded list.
