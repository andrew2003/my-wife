# ADR 0041: gateway route-contract test and known-gap table

Status: accepted (2026-12-15). Implements issue #656 (`docs/spec/60-web.md`, section 13; `docs/web-data-map.md`).

## Context

The web may only call routes listed in `docs/web-data-map.md`. Several of them do not exist yet (backend gaps B-01 to B-36), and a route can silently break when a gateway prefix changes.

## Decision

- `services/gateway/test/route-contract.test.ts` lists every route of the data map. For each it checks that the gateway forwards it to the owning service, that the service registers it (its source is scanned), and that a response passed through the gateway validates against the contract schema when one exists.
- Routes that fail are listed in a `KNOWN_GAPS` table, each with the backend gap that will add it. A listed gap that starts to exist fails the test, so the table only shrinks. An unlisted missing route fails and names itself.
- A second test fails when the data map names a path that the test does not list.
- No change to `packages/contracts`.

## Consequences

- Closing a gap means removing its line from `KNOWN_GAPS` in the same PR.
- Routes whose response schema needs a large fixture (budget overview, cell edit, contract sign, monitor start) are only checked for existence here; their shapes are tested in the owning services.
