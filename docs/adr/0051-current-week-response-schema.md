# ADR 0051: current week response schema

Status: accepted (2026-12-16). Implements issue #816 (gap B-46 in `docs/web-data-map.md`).

## Context

The schedule screen reads the open week id from `GET /weeks/current` to load `GET /weeks/:id/review`. The route returned `{ ok, data: { week } }` with no schema in `packages/contracts`, so the web would have had to redeclare it. The schedule entries of the gateway route-contract test also carried no schema.

## Decision

Add `CurrentWeekResponseSchema` to `packages/contracts/src/schedule/api.ts`: `okOrError` of `{ week: ScheduleWeekSchema }`. The route's shape is unchanged; the 404 `schedule.week_not_found` follows the common error shape. The route-contract test now validates six schedule routes against their schemas with fixtures: current week, weekly review, day timetable, days, finish-early and leave.

## Consequences

- No behavior change; additive contract only.
- The web imports the schema instead of redeclaring the shape.
