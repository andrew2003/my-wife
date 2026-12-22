# ADR 0135: Stored key test result and model list

Status: accepted (2026-12-22). MW-598 (#1420), backlog B-133. Spec: `docs/spec/30-ai.md` section 3, `docs/spec/60-web.md` section 11.

## Context

The settings screen shows when the key was last tested, what came of it, and which models the key can use with the time the list was fetched. `ai` stored none of this, had no way to test a stored key, and treated every failure of the list call as an invalid key, so a provider outage looked like a bad key.

## Decision

- `LlmKeyViewSchema` gains an optional `lastTest: { at, result } | null`, so bodies without it still parse; `ai` always sends it. `result` is `ok`, `refused` or `unreachable`.
- `POST /keys/test` tests the stored primary key and refreshes its list. It answers `{ key, models, fetchedAt }`, or `ai.key_not_found` (404), `ai.secrets_unavailable` (503), `ai.key_test_failed` (500).
- `GET /models` answers the stored `{ models, fetchedAt, lastTest }` of the primary key. It calls no provider.
- `refused` is a provider answer of 400, 401 or 403 (Google answers 400 for a bad key). Every other failure, including a timeout after 10 seconds and a list without models, is `unreachable`.
- A test changes `valid` only on `ok` or `refused`. `unreachable` records the test and leaves validity, model and list as they were. A change of validity publishes `llm_key.saved` or `llm_key.invalid`.
- A successful test keeps the current model. It picks one only for a key that has none because it was saved during an outage.
- `POST /keys` records the same facts. Switching the model with the same key keeps them.
- The facts are columns of `ai.llm_key` (migration 0002). No key material is added; the last-four hint waits for Q-0037.

## Consequences

`POST /keys` behaves as before: a new key that cannot be checked is stored as invalid and never replaces a working one. Its `lastTest` now tells `refused` from `unreachable`, and a later test makes it valid. Keys stored before this change have `lastTest: null` and an empty list until tested. Daily refresh of the list and replacement of a removed model stay with B-136.
