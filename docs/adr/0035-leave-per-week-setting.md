# ADR 0035: leave-per-week setting in the registry

Status: accepted (2026-12-15). Implements issue #634 (`docs/spec/20-schedule.md`, section 1b; `docs/spec/02-defaults.md`).

## Context

`docs/spec/02-defaults.md` lists `schedule.leave_per_week` (2), but the settings registry in `packages/contracts` had no such key. The schedule service must refuse a leave request beyond the weekly allowance, and that number must be a setting, never a hard-coded value (principle 1).

## Decision

Add the schedule-scope setting `schedule.leave_per_week` (non-negative integer, default 2), owned by `schedule`. Leave on a monitored block counts against it per calendar week (week start from `calendar.week_start_day`).

## Consequences

- Additive: no existing key or event changes.
- No new event: a granted leave is stored in the schedule service with its time and removes that occurrence.
