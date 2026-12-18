# ADR 0096: Setting for the retention of stored bank mail text

Status: accepted (2026-12-18). #1085, MW-461.

## Context

Spec 11, section 4, says the archived mail body is "subject to retention" but names no setting. The mail text (subject and body) is the most sensitive data ingest holds, and the parsed receipt does not need it once it is booked.

## Decision

- `packages/contracts` registry gains `ingest.mail_retention_days`: positive integer, default 90, user scope, owner `ingest`. The default is also listed in `docs/spec/02-defaults.md`.
- A cleanup job in ingest deletes the archived mail (the sealed subject and body) of a receipt whose mail was received more than the user's own retention before the time given to the job. The receipt, its parsed fields and its audit trail are kept; only the mail text goes.
- The user's value is read from identity per user; when absent the registry default applies. A user whose settings cannot be read is skipped in that run, never given the default, so a longer retention is not cut short.

## Consequences

Additive only. Deleted mail cannot be re-read; a receipt that still needs its mail (unknown layout waiting for the user) loses it only after the retention, like any other.
