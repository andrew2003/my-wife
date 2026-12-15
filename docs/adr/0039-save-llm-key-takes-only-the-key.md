# ADR 0039: saving an LLM key takes only the key

Status: accepted (2026-12-15). Implements issue #647 (`docs/spec/30-ai.md`, section 1).

## Context

The spec says the user enters only the key: the provider is recognised from the key and the list of models comes from the provider. `SaveLlmKeyRequest` still asked for `provider`, `model` and `role`, and the same schema doubled as the body of the model switch.

## Decision

- `SaveLlmKeyRequestSchema` (and `SaveKeyRequestSchema` in identity) becomes strict `{ apiKey }`. The old request with `provider`, `model` and `role` is rejected as invalid.
- The save response gains `models`: the model ids the provider lists for the key (empty when the key is invalid). `key` is unchanged; its `model` is a default picked by code and its `role` is `primary`.
- The old shape moves to the new `SwitchModelRequestSchema`, used by `POST /models/switch` (the `/model <name>` flow). The web type `SwitchInput` follows it.

## Consequences

- Breaking for any client that posts provider, model and role to `POST /keys`; the only caller was the switch flow, which now uses its own schema.
- `models` defaults to `[]`, so older responses still parse.
