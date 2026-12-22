# ADR 0139: contract for revoking a consent

Status: accepted (2026-12-22). #1440.

## Context

`DELETE /api/consents/:kind` had no response schema, so the route-contract test could not check it, including its `identity.consent_required` refusal. Spec 40 section 3 also requires `wake_photo` while the wake-up routine is at `commit`, which identity did not enforce.

## Decision

- `ConsentRevokeResponseSchema` in `packages/contracts`: `{kind, revoked}` or an error. It describes the answer identity already gave.
- Before revoking a granted `wake_photo`, identity reads the wake-up routine from `schedule` with the existing `GET /routines`. At `commit` (a pending lowering still counts) it answers 409 `identity.consent_required`.
- When `schedule` cannot be read, identity answers 503 `identity.wake_level_unavailable` and keeps the consent.

## Consequences

- No change to `schedule`, and no new route or event.
- Turning `wake_photo` off takes effect only after the lowering from `commit` has applied (the next week).
- Revoking `wake_photo` needs `schedule` to be up.
