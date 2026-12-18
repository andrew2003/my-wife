# ADR 0104: Evidence catalogue route

Status: accepted (2026-12-19). #1183, MW-484. Spec: `docs/spec/60-web.md` section 7 (faults and penalties tab) and `docs/spec/12-rules.md` ("Evidence"). Owner decision AZ-A (`docs/decisions.md`): add a seventh row for abandoned committed habits.

## Context

The faults tab shows the evidence catalogue, but the accepted kinds lived only in `services/rules` and the matching rules only in the spec text.

## Decision

Additive only.

- `rules/api.ts`: `EvidenceCatalogueKeySchema`, `EvidenceCatalogueRowSchema` (`key`, `faultType`, `kinds[]`, `ruleKey`) and `EvidenceCatalogueResponseSchema`.
- `GET /faults/evidence-catalogue` in `rules` returns seven rows: `late_start`, `no_face`, `camera_off`, `tab_away`, `wake_late`, `bedtime_missed`, then `abandoned_habit` (fault type `routine_missed`, the same accepted kinds as that type).
- The kinds are built from `ACCEPTED_EVIDENCE_KINDS`, the table the review uses, so the catalogue cannot drift from the rules.
- The matching rule is a locale key `rules.evidence_rule.<key>` with text in the `vi` and `en` locale files; no user-facing text is in the response.
- The gateway already forwards the `/faults` prefix; the route-contract test covers the new route.

## Consequences

No breaking change, no migration. `heartbeat_lost` shares the `camera_off` kinds and has no row of its own.
