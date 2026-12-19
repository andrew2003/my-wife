# ADR 0118: Inbox topic and awaiting-answer filters

Status: accepted (2026-12-19). MW-513, backlog B-104. Spec: `docs/web-data-map.md` (Messages, Q-BR).

## Context

The Messages screen filters by "Task reminders", "Money", "Routines" and "Waiting for your answer". `InboxItemSchema` had no topic, and `InboxQuerySchema.state` takes one value while an open question is in one of three states.

## Decision

Contract (additive; old readers and samples still parse):

- `MessageTopicSchema`: `task`, `money`, `routine`, `other`. `other` is shown only under All.
- `OutboundMessageSchema` gains an optional `topic`, set by the sender. `RecordThreadEntryRequestSchema` gains an optional `topic`.
- `InboxItemSchema` gains `topic` (default `other`).
- `InboxQuerySchema` gains `topic` and `awaitingAnswer`. `awaitingAnswer=true` keeps messages whose question is `created`, `delivered` or `delivered_inbox_only` (`AWAITING_ANSWER_STATES`); `false` keeps the rest.

Service (notify): when a sender sets no topic, notify applies the rule of Q-BR: wake-up is `routine`; digests, schedule and monitor (tasks, timetable blocks, focus sessions) are `task`; budget, ingest and rules are `money`; anything else is `other`. Filters run inside the page scan, so the cursor works under each filter.

## Consequences

Senders may set `topic` explicitly (for example schedule for a routine reminder); until then the fallback applies. The web screen sends `topic` and `awaitingAnswer` in a later issue.
