# ADR 0110: Contract status schema

Status: accepted (2026-12-19). #1187, MW-488, gap B-84 of `docs/web-data-map.md`, question Q-AY (answer A). Spec: `docs/spec/60-web.md` section 7 (budget).

## Context

`GET /contracts/status` had no schema. It returned the cycle id, the contract id and the loosening lock, but not the signed date, the penalty tiers, the weekly cap or the unlock condition of the penalty savings fund that the penalties tab shows.

## Decision

Additive only.

- `rules/api.ts`: `ContractStatusSchema` (a union on `state`), `ContractStatus` and `ContractStatusResponseSchema`.
- `state` `signed`: the existing fields plus `signedAt`, `thresholds`, `weeklyCapVnd` and `penaltySavingsUnlock` (`{ kind, value }`, the one stored condition), all read from the stored signed summary of the open cycle's contract. Nothing is recomputed from settings, so a later settings change never rewrites it.
- `state` `unsigned`: the cycle is open and has no signed contract; `contractId` is null and no summary is returned.
- `data` stays null when no cycle has opened yet, as before, so existing readers (monitor, web) keep working.

## Consequences

No breaking change, no migration. Existing fields keep their names and meaning; `state` is new. Readers that ignore unknown fields are unaffected.
