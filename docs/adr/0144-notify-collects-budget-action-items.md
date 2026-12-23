# ADR 0144: notify collects the budget action items

Status: accepted (2026-12-23). Extends ADR 0142. Implements part of issue #1411.

## Context

`budget` publishes no action items (ADR 0032). The facts behind four of its kinds can already be read over existing routes.

## Decision

`notify` pulls them as it pulls the `rules` kinds (ADR 0142), from `GET /budget/overview` and, only while the cycle is `awaiting_funds`, `GET /budget/funding`, and replaces the set of owner `budget`. `budget` must not push to `PUT /action-items` unless the pull is removed in the same change. Every read must succeed, else the stored set stays. When `budget` cannot read a receipt's state from `ingest` it still answers, with the header `x-receipt-state: unavailable`, and `notify` treats that as a failed read, so an outage neither resolves nor swaps an item; no budget item opens or closes meanwhile.

| Kind | Read from | Ref |
| --- | --- | --- |
| `transaction_unassigned` | an anomaly with an `expense`; a cash or foreign card payment of the current cycle without a category | anomaly or transaction id |
| `balance_mismatch` | an anomaly with a `missingReceipt` | anomaly id |
| `template_confirmation` | an anomaly with a `receipt` | anomaly id |
| `cycle_funding` | an account with an amount to transfer and no covering receipt | `<cycle id>:<account id>` |

A cash or card payment links to `/inbox`, where its question is answered; the anomaly list does not show it.

A delivered question whose `subjectRef` names the anomaly or transaction marks `transaction_unassigned` as messaged.

Transfers of a signed next cycle are not listed before that cycle awaits its funds, because funding it early is optional.

Not covered: `commitment_unsigned` (no setting says when the next cycle is near), `setup_incomplete` and `channel_unhealthy` outside calendars.

## Consequences

- The only change to `budget` is the response header; no change to the contracts.
- Every collection reads the whole overview.
- `budget` keeps balance gaps and snapshots in memory, so after its restart a `balance_mismatch` item is removed for good: the next balance is only a new baseline and does not find the old gap again.
