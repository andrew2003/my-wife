# ADR 0113: The fault summary carries the server's local day

Status: accepted (2026-12-19). #1219, MW-497. Spec: `docs/spec/60-web.md` section 7 (budget). Related: ADR 0100, ADR 0112.

## Context

The faults tab needs to know what "today" is in the user's time zone (for week labels and the running-week marks). Without a server value the web would guess from the browser clock, which differs from the user's configured time zone and ignores the simulated demo clock.

## Decision

- `FaultSummary` gains `today`, a required string `YYYY-MM-DD`: the local day of the clock `rules` uses, in the user's time zone (`calendar.time_zone`; UTC when no calendar is known).
- `rules` formats its injected `now()` with the same calendar reader as `weekFirstDay`, so the demo clock drives it and no direct clock read is added.
- The gateway route `GET /api/faults/summary` forwards it unchanged, and its contract test sample includes it.

## Consequences

`today` is required, so a consumer that builds a `FaultSummary` by hand must add it. The web reads it and never calls the browser clock for this purpose.
