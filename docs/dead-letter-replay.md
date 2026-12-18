# Dead letters of `rules` and how to replay them

`rules` takes its events from the JetStream stream `RULES_EVENTS` (and `RECEIPTS`). A message it cannot handle is copied to the stream `RULES_EVENTS_DEAD` and acknowledged, so it is never lost. With a subject prefix the stream names carry it (`jetstreamName`); the examples below use no prefix.

## When a message goes to the dead-letter stream

| Reason header | Cause | Policy |
| --- | --- | --- |
| `invalid_event` | The route refused the body as invalid (HTTP 400). | At once; no retry can fix a malformed event. |
| `cycle_not_found` | An `overspend.detected` names a cycle that `budget` does not hold for the user (`GET /budget/cycles/:cycleId` answered 404 `budget.cycle_not_found`, ADR 0090). | At once, with one warning that carries the cycle id only. |
| `unexpected_type` | The subject is not one `rules` handles. | At once. |
| `max_deliveries` | Every other failure (budget or identity down, a 5xx) is retried with backoff (1 s, 5 s, 30 s, 2 min, then 5 min) up to 300 deliveries, about a day. | After the last delivery. |

A cycle that is no longer in force is not a failure: `rules` reads it through `GET /budget/cycles/:cycleId` and books the penalty as usual.

Each copy keeps the original body and carries the headers `reason`, `delivery-count` and `source-sequence`.

## Replay

Replay after the cause is fixed (budget is back, or the missing cycle exists). It is safe to repeat: `rules` books one entry per source key (for example `overspend:<cycle>:<week>:<category>`), so a second delivery adds nothing.

1. List what is waiting and why:

   ```sh
   nats stream info RULES_EVENTS_DEAD
   nats stream view RULES_EVENTS_DEAD --raw
   ```

   Read the `reason` header of each message; replay only those whose cause is gone. A `cycle_not_found` message needs the cycle fixed first, otherwise it lands here again.

2. Publish the body again on the original subject. The subject is `<prefix>.<event type>`, and the type is in the body (`type` of the envelope). The message id of a dead letter is `<stream>-<durable>-<source-sequence>`; do not reuse it.

   ```sh
   nats stream get RULES_EVENTS_DEAD <sequence> --json | jq -r .data | base64 -d > event.json
   nats pub "$(jq -r .type event.json)" --force-stdin < event.json
   ```

   With a subject prefix, put it in front of the type (`<prefix>.overspend.detected`).

3. Check that the consumer took it: `nats consumer info RULES_EVENTS rules-overspend` shows no pending message, and the penalty is in the ledger (`GET /penalties` of `rules`).

4. Remove the replayed copy so it is not replayed twice: `nats stream rmm RULES_EVENTS_DEAD <sequence>`.

Event bodies are untrusted data: replay them as they are, never edit an amount or an id by hand. If an event must change, fix the cause in the source service and let it publish again.
