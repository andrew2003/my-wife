# ADR 0052: timeline notes of the weekly review

Status: accepted (2026-12-16). Amends ADR 0048. Implements issue #820 (gap B-48 in `docs/web-data-map.md`).

## Context

ADR 0048 chose review notes only from totals (late count, fault points, streak). The review tab of the `Schedule` artboard shows sentences about the days so far: "Woke up on time all 6 days", "Deep work block done on 5 of 6 days", "Thursday's deep work block started late", "This morning you reviewed the weekly plan 20 minutes late". The web may not invent them.

## Decision

`messageKey` stays a free string, so `packages/contracts` does not change. The existing keys of ADR 0048 stay available. New keys (text and plural forms come from the `vi` and `en` locale files, added by the web issue MW-271):

| Key | Params | Meaning |
| --- | --- | --- |
| `schedule.review.well.wake_on_time` | `days`, `of` | Wake check-ins on time over the days so far. |
| `schedule.review.well.block_streak` | `block`, `days`, `of` | The repeating task block (title) done on `days` of the `of` days it has begun. |
| `schedule.review.watch.late_start` | `weekday`, `block` | A block started late on an earlier day. `weekday` is an English lowercase day name (`monday` to `sunday`); the web localizes it. |
| `schedule.review.watch.late_today` | `block`, `minutes` | A block started late today. |

Selection (code, hard facts only, in the user's time zone, now taken from the clock parameter):

- Days so far are the dates up to today. A wake day is counted when a wake challenge exists for it and its photo window is over or answered. It is on time when the photo grade is `pass` and arrived within `routine.wake_grace_minutes`.
- `wake_on_time` appears only when every counted wake day was on time (so a missed check-in drops it).
- A block occurrence is a plan task with a window, not cancelled, whose start has passed. Its lateness is the first work session start minus the window start. Late means more than `monitor.late_start_grace_minutes`.
- `block_streak`: the title with the most done occurrences, at least 2; ties go to the higher share, then to the first seen.
- `late_start`: among late occurrences on days before today, the latest day, then the longest lateness. `late_today`: the longest late occurrence today.
- Order per list: new keys first, then the ADR 0048 keys in their old order. Each list is cut to two notes.
- Without a clock (callers of `buildReview` that pass none) the new keys are skipped.

## Consequences

- The ADR 0048 keys `late` and `faults` can be pushed out of the two-note cap when timeline notes exist; the counts stay in `late.count` and `faults`.
- A week with no wake challenges or no windowed tasks gets no timeline notes.
