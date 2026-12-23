# ADR 0137: The end of a fault signal reaches `rules`

Status: accepted (2026-12-22). #1427.

## Context

Spec 12 compares evidence with the time span of the fault. `fault.detected` carries only the start of the signal, and it is published when the ticket opens, often while the signal still goes on. `rules` could only assume the time the signal had to last for the fault to open, so evidence stamped later in the real period was rejected.

## Decision

`packages/contracts/src/monitor/events.ts` gains one optional field and one event.

| Item | Meaning |
| --- | --- |
| `fault.detected.signalEndedAt` | ISO date and time when the signal had already ended; `null` while it goes on; absent from an older publisher |
| `fault.signal_ended` | `{ signalRef, endedAt }`, sent once the end of an ongoing signal is known |

- `monitor` takes the end from: the next heartbeat (`heartbeat_lost`), the end the browser reports (`camera_off`, `no_face`, `tab_away`), the first camera signal or else the block end (`late_start`), and the session end for anything still open. A failed publish is retried by the gap check.
- `fault.signal_ended` is stored in the `FAULTS` stream with the other fault events. `rules` keeps the end on the fault with an audit record. The first end stays, a final fault is never changed, and an end that arrives before its fault is delivered again.
- The evidence period runs from the start to the end, and is never shorter than the minimum used before. While the signal goes on it reaches the time of the review. Without the field the minimum applies, as before.
- Excusing evidence for a `late_start` still has to cover only that minimum, so a longer real period can never turn an accepted file into a partly accepted one.
- `schemaVersion` stays 1.

## Consequences

- Stored faults and events stay valid and are not rewritten.
- Deploy `rules` before `monitor`. An old `rules` drops the field, but does not know the new event and would retry it until it is updated.
- Tickets and sessions of `monitor` live in memory. The signals that still wait for their end are also kept in `monitor.open_signal` (#1430), so the end follows after a restart. A session lost that way is ended by the first of: its next heartbeat (`heartbeat_lost`), the end the browser reports, `session.ended` or the end request, and the user's next session. While none of these happens the period stays open up to the review. This errs in the user's favor.
