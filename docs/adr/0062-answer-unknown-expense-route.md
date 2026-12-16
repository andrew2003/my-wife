# 0062. Web route to answer an open unknown expense

- Status: accepted
- Date: 2026-12-16
- Issue: #861, gap B-54 in the web data map

## Context

The budget overview shows each open unknown expense with a button per offered category (ADR 0061),
but only the chat reply could answer it.

## Decision

`POST /budget/anomalies/:id/category` (web: `/api/budget/anomalies/:id/category`; the gateway
already forwards `/budget`, so it needs no new entry). `:id` is the anomaly id of the overview.

- Request `AnswerUnknownExpenseRequestSchema`: `{ categoryId }`.
- Response `AnswerUnknownExpenseResponseSchema`: `{ anomalyId, categoryId, transactionId }`.
- The booking is the same function the chat reply uses: offered categories only, one transaction,
  audit records, then `txn.recorded` and `anomaly.resolved`.

| Refusal                                    | Status | Code                              |
| ------------------------------------------ | ------ | --------------------------------- |
| No user                                    | 401    | `unauthorized`                    |
| No `categoryId`                            | 400    | `invalid_request`                 |
| Unknown id, or another user's expense      | 404    | `budget.anomaly_not_found`        |
| Category not offered                       | 400    | `budget.category_not_offered`     |
| Already answered or already booked         | 409    | `budget.anomaly_already_answered` |
| The expense's cycle is no longer running   | 409    | `budget.cycle_not_running`        |

A refusal changes no money and writes no audit record.

## Consequences

- If publishing fails after the booking, the request fails with 500. `budget` sends the owed
  events again on a timer (#870); posting again also books nothing, sends them and answers 409.
- `notify` consumes `anomaly.resolved` and cancels the pending question of that anomaly, matched on
  the user, the `budget` source and the question's `subjectRef` (`anomaly:<id>`).
