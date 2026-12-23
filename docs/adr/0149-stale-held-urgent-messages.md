# ADR 0149: a held urgent message that has gone stale is dropped

Status: accepted (2026-12-24). #1621. Supersedes one clause of ADR 0147 ("`monitor` no longer drops a message the minimum gap held back").

## Context

A message held by `monitor.urgent_min_gap_minutes` had no age limit. After a `notify` outage, or in a very large burst, a question could be sent hours late and start the silence limit then. Product principle 3: penalties rest only on hard facts.

## Decision

`monitor` drops a held first message in two cases.

- Its sends kept failing for the silence limit (at least the registry default) while it was the oldest message waiting for that user. Messages behind it have not had their turn, so the outage is not counted against them. A failure followed by another delivered message, or by a pause, is forgotten.
- Its ticket is as old as the registry default of `fault.min_answer_hours`, counted like the other limits from the end of a pause that held it. The user's own value is not used: lowering it would drop questions already held.

The ticket stays as it is, and the fault follows the rule of ADR 0147 for a question never delivered: no points. No contract changes.

## Consequences

- In a long outage the queue gives up one message per silence limit; the rest are sent when `notify` is back.
- The rest of ADR 0147 is unchanged.
