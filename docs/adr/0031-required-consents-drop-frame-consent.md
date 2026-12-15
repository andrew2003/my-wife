# ADR 0031: required consents are enforced; the frame consent is dropped

Status: accepted (2026-12-15). Implements issue #617 (`docs/spec/40-identity-onboarding.md`, section 3).

## Context

Spec 40 lists seven consents: `camera`, `wake_photo`, `evidence`, `email`, `bank`, `google_sync`, `apple_calendar_sync`. The contract still held `vision_frame` (one frame to a vision model on appeal), which belongs to the removed frame appeal flow, and lacked `evidence`.

## Decision

- `ConsentKind` drops `vision_frame` and gains `evidence`.
- `camera`, `email` and `bank` cannot be revoked while the account is `active`: `DELETE /consents/:kind` answers 409 `identity.consent_required`. Sync consents stay revocable and revoking stops the feature at once.
- `POST /consents/ask` with a trigger (`evidence_upload` or `wake_up_commit`) tells the caller which consent to request (`evidence` or `wake_photo`) and whether it is still needed.

- `REQUIRED_CONSENTS` (`camera`, `email`, `bank`) is exported from `packages/contracts` so identity and the web read one list. The web shows a "required" label instead of a revoke button for these kinds and shows an inline message if identity still answers 409.

## Consequences

- Breaking for any client that sends `vision_frame`; the web locale texts for it are replaced by `evidence` texts.
- The old rules test on the frame consent is replaced by a test that the kind is gone.
