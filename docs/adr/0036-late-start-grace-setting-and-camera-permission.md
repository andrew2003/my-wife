# ADR 0036: late-start grace setting and the camera permission on session start

Status: accepted (2026-12-15). Implements issue #631 (`docs/spec/21-monitor.md`, sections 1 and 2; `docs/spec/02-defaults.md`).

## Context

`docs/spec/02-defaults.md` lists `monitor.late_start_grace_minutes` (5), but the settings registry had no such key, so the `late_start` signal could not read it (principle 1). The spec also says that a blocked camera permission stops a monitored session from starting and the warning is shown, but the start request carried no camera state and no error code existed for it. The owner answered Q-0014 point 6 with A: the camera is mandatory only at supervision level `full` on a computer.

## Decision

- Add the user-scope setting `monitor.late_start_grace_minutes` (positive integer, default 5), owned by `monitor`.
- Add the optional field `cameraPermission` (`granted` or `blocked`) to `MonitorStartSessionRequestSchema`, and the error code `camera.permission_blocked` to `MonitorErrorCodeSchema`. The browser only reports the permission state; no image is involved.

## Consequences

- Additive: no existing key, field or event changes; old clients that omit `cameraPermission` behave as before.
