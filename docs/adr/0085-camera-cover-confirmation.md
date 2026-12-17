# ADR 0085: the client confirms a covered camera and merges short gaps

Status: accepted (2026-12-18). Implements the review of #945 (`docs/spec/21-monitor.md`, section 2).

## Context

`monitor` opens a reason ticket for `camera_off` as soon as a heartbeat reports it, once per session and reported start. A single dark frame, such as the black first frame of a camera that is warming up, would therefore be a fault. A measurement that oscillates around a cut-off would also create a new episode, with a new start, on each crossing.

## Decision

`packages/contracts` gains `monitor.camera_covered_confirm_seconds` (default 3, positive integer, `user` scope, owned by `web`). The browser uses it for detection robustness:

- A covered frame is reported only once the cover has lasted this long, dated from its first frame. An ended camera track is reported at once.
- A reported `camera_off` or soft episode ends only after its condition has been absent this long; the end is dated at the first frame without it. A hidden tab or a pause does not end a `camera_off` episode, so one cover keeps one start.
- `no_face` has no such gap: the server measures its duration, and joining two absences could create a fault from time when the face was seen.

## Consequences

The server still gives `camera_off` no duration and penalty rules do not change. A cover shorter than the setting is not reported.
