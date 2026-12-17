# ADR 0086: pause and resume of the pomodoro clock

Status: accepted (2026-12-18). Implements #1038 (`docs/spec/60-web.md`, section 6; `docs/spec/21-monitor.md`, section 4).

## Context

The focus session screen needs a pause that stops the work clock. The server owns that clock in `schedule`, while the pause limits are settings named after `monitor`, whose breaks only pause monitoring and belong to a monitoring session with its own id.

## Decision

`schedule` gains `POST /sessions/:id/pause` and `POST /sessions/:id/resume`. `packages/contracts` gains:

- `SessionViewSchema.pause` (`{ startedAt, endsAt }` or null);
- `PauseSessionResponseSchema`, `ResumeSessionResponseSchema` and their refusal codes;
- events `session.paused` (`sessionId`, `taskId`, `pausedAt`, `resumeBy`) and `session.resumed` (`sessionId`, `taskId`, `resumedAt`).

The limits are the user's `monitor.breaks_per_day` and `monitor.break_max_minutes`. Pauses are counted per calendar day of the user's time zone, across the user's sessions. A pause lasts at most the maximum: after that the clock runs again without any action.

## Consequences

- While paused, `remainingSeconds` is frozen and `plannedEndAt` is unchanged; it moves by the paused time on resume (or when the maximum is reached).
- Paused time is not counted as worked time in the weekly review.
- A pause creates no fault in `schedule`. `monitor` does not consume the two events yet (#389). Until it does, a monitoring session is paused only through `POST /breaks/start`, and that route keeps its own count.
