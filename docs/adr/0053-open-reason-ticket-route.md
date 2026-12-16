# ADR 0053: open reason ticket route

Status: accepted (2026-12-16). Implements issue #833 (`docs/spec/21-monitor.md`, section 3).

## Context

The focus session screen polls `GET /api/monitor/tickets/open` for the urgent reason prompt (#517), but `monitor` never served it, so every poll answered 404.

## Decision

- `monitor` serves `GET /tickets/open` for the signed-in user. `OpenReasonTicketResponseSchema` in `packages/contracts` is `{ ticket: { id, answerBy } | null }` in the usual envelope.
- A ticket is returned while it is `open` or `escalated`; if there are several, the one with the earliest `answerBy`.
- `answerBy` is the end of the current escalation stage: ticket creation plus `monitor.urgent_chat_after_seconds` (the countdown of the web prompt), then the silence deadline, which is the delivered first send (ticket creation when nothing was delivered) plus `monitor.urgent_silent_fault_after_seconds`.
- A ticket past the silence deadline is not returned, delivered or not, even before the urgent job has marked it `expired`.

## Consequences

- The countdown restarts once, when the prompt escalates to chat.
- The urgent job still marks only delivered tickets `expired`, so an undelivered ticket keeps the state `open` after this route stops returning it.
