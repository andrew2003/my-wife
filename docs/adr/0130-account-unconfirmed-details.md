# ADR 0130: Details of `budget.account_unconfirmed`

Status: accepted (2026-12-20). #681, MW-283.

## Context

The budget sheet links each unconfirmed account when a signature is refused. The shape of the refusal's `details` existed only as a type in `budget`, so the web had to declare its own schema.

## Decision

Add `AccountUnconfirmedDetailsSchema` (`accountIds`) to `packages/contracts`. `budget` types its refusal with it, the web parses with it and the route-contract test validates the `POST /contracts/sign` sample against it. No response changes.

## Consequences

A change to these details is a contract change.
