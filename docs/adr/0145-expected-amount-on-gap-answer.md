# 0145. The answer to a balance gap says which amount was listed

Date: 2026-12-23. Status: accepted. Issue MW-674 (#1559). Extends ADR 0109.

## Context

An answer to a `missing_receipt` row books the gap budget holds after checking its period again.
That gap can be larger than the one the user saw: rejecting an unknown read starts no recheck, and
a later event can store a new amount while the screen still shows the old one. The user then books
money they never agreed to.

## Decision

`AnswerBalanceGapRequest` gets an optional `expectedGapVnd` (positive integer VND): the amount the
user saw. It is never booked; it only guards. When the gap after the recheck is larger, `budget`
books nothing and answers 409 `budget.gap_changed`; the list then shows the new amount. A smaller
gap is booked as before (MW-671). Without the field, the amount held before the recheck is used.

## Alternatives

Remembering on the server what was last listed was rejected: `notify`, `ai` and `rules` also read
`/budget/overview`, so a read does not mean the user saw the amount, and two open screens would
share one memory.

## Consequences

The field is optional, so old clients keep working, with the weaker guard: they are not protected
from an amount stored between listing and answering. The web sends the field and reads the list
again on the refusal.
