# ADR 0042: remove superseded settings keys and the magic-link login method

Status: accepted (2026-12-15). Implements issue #659 (`docs/spec/02-defaults.md`, `docs/spec/00-final-decisions.md`, audit section 2.1).

## Context

The final decisions replaced invitations and magic links with a sign-in allowlist, replaced appeals with evidence review, removed the export, and removed `heartbeat_lost` as its own fault type (it is a `camera_off` fault). Several settings and the `magic_link` value of `LOGIN_METHOD` outlived those decisions. The defaults table also has keys the registry lacks.

## Decision

- Remove `trial.final_appeal_hours`, `reason.supplement_window_hours`, `identity.export_ttl_hours` and `fault.weight.heartbeat_lost`. The keys `appeal.window_hours`, `identity.invitation_ttl_days` and `identity.magic_link_ttl_minutes` are already absent from the registry and stay out.
- `fault.waivers_per_week` defaults to 0 (waiver cards are not offered in the web).
- Add `commands.enabled` (map of command name to boolean, empty means every built-in command on), `commands.custom` (list of custom command inputs), `ai.companion_remark_cache_hours` (24) and `contract.penalty_savings_unlock` (`end_of_first_cycle_after_trial`, or `{date}`, or `{goalAmountVnd}`).
- `LOGIN_METHOD` accepts only `google`.
- `routine.commit.<routine>` is a per-routine key family, not a static key; it is added with the routine commit issue.

## Consequences

- Breaking for readers of the removed keys. Direct consumers are fixed here: the rules weight for a legacy `heartbeat_lost` fault reads `fault.weight.camera_off`; the identity export link uses a fixed 24 hour lifetime until the export routes are removed (audit section 2.2).
- Extra keys not in the table (`chat.max_custom_commands`, `routine.retention.failed_wake_photo_hours`) stay for now; the spec table should list them.
