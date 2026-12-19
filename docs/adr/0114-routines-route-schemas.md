# ADR 0114: Contract schemas for the routines routes

Status: accepted (2026-12-19). #1232, MW-502. Spec: `docs/spec/60-web.md` (Routines), `docs/web-data-map.md` rows B-96, B-30, B-31, B-97, B-98. Decisions: Q-BE to Q-BI, option A.

## Context

The routines routes and `GET /wake/today` return service-local types, so the web cannot use contract types and the route-contract test cannot validate them. `SetRoutineLevelRequestSchema` has a shape no route accepts.

## Decision

New file `packages/contracts/src/schedule/routines.ts`, exported from the schedule index. No existing schema changes.

- `RoutineViewSchema`: `id`, `kind` (`RoutineKindSchema`, `custom` for a user routine), `name` (null for a starter routine), `time` (local `HH:MM`), `leadMinutes`, `level`, `commit` (`method` photo_challenge | button | web_activity, `graceMinutes`, `faultWeight`; returned at every level), `pendingChange` (`to`, `effectiveFrom`) or null, `week` (seven `{ date, mark }`, mark `kept` | `late` | `none`, meaning Q-BF, decided by code: `kept` is on time, `late` is late or missed, `none` is not due, not yet come, or the level is off or remind) and `streak` (consecutive kept days).
- `GET /routines`: `{ today, routines }`; `today` is the local day of the service clock (as ADR 0113).
- `POST /routines/level-changes`: request `{ routineId, from, to }` (what the route parses today), response `{ change }`. `DELETE /routines/level-changes/:routineId`: `{ cancelled: true }`.
- `POST /routines/checkins`: request `{ routineId }`, response `{ recorded }`.
- Create (`name`, `time`, `level` remind | track | commit), update (any subset, `commit` partial), delete (`{ deleted, pendingChange }`; at `commit` the routine stays until next week). The response of create and update is `{ routine }`.
- `GET /wake/today`: `{ wake }` or null. The wake view keeps the existing fields and adds the challenge prompt (`messageKey`, `params`, `expiresAt`, as `WakeChallengeSchema`) and `onTime` (B-97), so the web never judges lateness.
- Not decided here: the paths of create, update and delete (`POST /routines`, `PUT` and `DELETE /routines/:id` are expected) and the gateway entries for them; they come with the service issue.

## Consequences

The schedule service, gateway and web issues implement and consume these shapes; the existing `SetRoutineLevelRequestSchema` stays until nothing uses it. The wake streak for the companion bubble (B-98) is `streak` of the wake routine.
