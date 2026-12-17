# ADR 0083: the open reason ticket names its signal

Status: accepted (2026-12-18). Implements issue #737 (`docs/spec/21-monitor.md`, sections 2 and 3). Extends ADR 0053.

## Context

`monitor` now opens reason tickets for the hard signals a browser reports, not only for a lost heartbeat or a late start. The focus session screen needs to say which signal the prompt is about, and `GET /tickets/open` returned only `id` and `answerBy`.

## Decision

- `packages/contracts` gains `TicketSignalSchema`: the hard signals plus `late_start`.
- The ticket of `OpenReasonTicketResponseSchema` gains `signal`. `monitor` always sends it.
- The field is optional in the schema, so a client fixture or an older server answer without it still parses.

## Consequences

The web can show a text per signal in its own issue, and may then make the field required. No route or event changes.
