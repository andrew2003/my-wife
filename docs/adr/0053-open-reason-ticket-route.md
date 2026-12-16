# ADR 0053: open reason ticket route

Status: accepted (2026-12-16). Implements issue #833 (`docs/spec/21-monitor.md`, section 3).

## Context

The focus session screen polls `GET /api/monitor/tickets/open` for the urgent reason prompt (#517), but `monitor` never served it, so every poll answered 404.

## Decision

- `monitor` serves `GET /tickets/open` for the signed-in user. `OpenReasonTicketResponseSchema` in `packages/contracts` is `{ ticket: { id, answerBy } | null }` in the usual envelope.
- A ticket is returned while it is `open` or `escalated`; if there are several, the newest one.
- `answerBy` is the end of the current escalation stage: ticket creation plus `monitor.urgent_chat_after_seconds` (the countdown of the web prompt), then the silence deadline, which is the delivered first send plus `monitor.urgent_silent_fault_after_seconds`.
- A delivered ticket past the silence deadline is not returned, even before the urgent job has marked it `expired`.

## Consequences

- The countdown restarts once, when the prompt escalates to chat.
- A ticket whose urgent message was never delivered does not expire (the urgent job's rule), so it stays returned until answered.
