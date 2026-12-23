# ADR 0147: `rules` learns when the urgent message was delivered

Status: accepted (2026-12-24). #1610.

## Context

`rules` timed a silent fault from the opening of its reason ticket. The minimum gap between urgent messages can hold the message back, and a message can be dropped (#261), so a fault could be recorded as silent shortly after, before, or without the question reaching the user. Product principle 3: penalties rest only on hard facts.

## Decision

`urgent.sent` in `packages/contracts/src/monitor/events.ts` gains one optional field.

| Item | Meaning |
| --- | --- |
| `urgent.sent.signalRef` | The signal of the ticket's fault, the key `rules` knows it by; absent from an older publisher |

- `monitor` publishes `urgent.sent` only once `notify` reports the message delivered, and now stores it in the `FAULTS` stream with the fault events, so it is not lost while `rules` is down and is read after its `fault.detected`.
- The first report starts the silence limit of a `pending_reason` monitor fault, with an audit record. Later reports change nothing. A report that arrives before its fault is delivered again.
- A fault with no report never times out. At its deadline it becomes `final`, outcome `kept`, with no points.
- A delivered one gets full points at its deadline when at least the silence limit remained after the delivery; a limit set above the registry default counts as the default here.
- `monitor` no longer drops a message the minimum gap held back, and applies no gap longer than the registry default. The time it has to send a message is the silence limit or the registry default, whichever is longer.
- An unanswered fault is otherwise unchanged: the user can still answer it on its card until the deadline.
- Routine faults have no urgent message and are timed as before.
- `schemaVersion` stays 1.

## Consequences

- Deploy `rules` before `monitor`: an old `rules` does not know the new subject of the stream and would retry it.
- A fault stored before this change keeps the start time it has.
- A monitor fault whose report never reaches `rules` costs nothing, also when the user saw the prompt on the session screen.
