# ADR 0148: proof of asking before a routine fault is silent

Status: accepted (2026-12-24). #1622. Supersedes the routine clause of ADR 0147 ("Routine faults have no urgent message and are timed as before").

## Context

A routine fault (`wake_late`, `bedtime_missed`, `routine_missed`) was timed from the late report. Nothing asked the user about it, so it could be recorded as silent although no question ever reached them. Product principle 3: penalties rest only on hard facts.

## Decision

- The fault job of `rules` asks for a reason on each `pending_reason` routine fault through the internal request `POST /internal/fault-questions` of `notify`. The body is an `OutboundMessage`: class `timed`, `isWakeUp` false, id `fault-question-<faultId>`. No contract in `packages/contracts` changes.
- `notify` answers `delivered: true` only after the chat adapter (Telegram or Discord) accepted the message. The list in Messages and web push are not proof. Quiet hours hold the message: it is not sent and the answer is `delivered: false`; no digest carries it. It is also not sent while quiet hours cannot be read. A refused send is tried again after the delivery backoff.
- `askedAt` is the delivery instant, never earlier than `occurredAt`. It is set once, with a `fault.question_delivered` audit record.
- The job asks again until the question is delivered, the fault is no longer `pending_reason`, or its deadline passes. A waived fault is never asked about.
- The limit stays `monitor.urgent_silent_fault_after_seconds`. A question never delivered is not silent: the fault becomes `final` at its deadline, outcome `kept`, with no points, and the user can answer until then. A late delivery follows the rule of ADR 0147 for the deadline.

## Consequences

- A user without a linked chat is never charged for silence on a routine fault.
- Deploy `notify` before `rules`; until then the request fails and nothing times out.
- A routine fault stored before this change keeps its start time.
- `notify` remembers delivered questions in memory and in the message list. If both are lost and `rules` never got the answer, the question can be sent twice.
