# ADR 0084: camera analysis thresholds are settings

Status: accepted (2026-12-18). Implements issue #1046, a prerequisite of #945 (`docs/spec/21-monitor.md`, section 2).

## Context

The camera analysis in the browser needs cut-offs to turn a frame into a signal. None was in the settings registry, and no business number may be hard-coded. The decision of 2026-11-27 ("M3 audit: camera thresholds") asked for `monitor.camera_covered_variance_below` and `monitor.camera_off_seconds`. The later decision of 2026-12-17 (#737) and spec 21 give `camera_off` no duration.

## Decision

`packages/contracts` gains these settings, all `user` scope and owned by `web`:

| Key | Default | Range |
| --- | --- | --- |
| `monitor.camera_covered_variance_below` | 20 | above 0, at most 16256 |
| `monitor.looking_away_yaw_degrees` | 30 | above 0, at most 90 |
| `monitor.head_down_pitch_degrees` | 20 | above 0, at most 90 |
| `monitor.yawn_jaw_open_above` | 0.6 | above 0, at most 1 |
| `monitor.drowsy_eye_closed_above` | 0.5 | above 0, at most 1 |
| `monitor.drowsy_seconds` | 2 | positive integer |

- The variance is that of the frame's grey levels on the 0 to 255 scale; 16256 is just under the largest possible value.
- `monitor.camera_off_seconds` is not added. Penalty behaviour does not change.
- Like the other detection settings (`monitor.no_face_seconds`), none is under the loosening lock of `rules`.

## Consequences

#945 reads these keys through the settings API. The defaults are first estimates and have not been measured on real cameras.
