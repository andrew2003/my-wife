# Monitor service

Owner: `monitor`, with the browser-side camera and timer code in `apps/web`. Focus monitoring: heartbeats, hard and soft signals, urgent messages, reasons, breaks, tapering supervision. Fault scoring and penalties are in `12-rules.md`.

## 1. Principles

- The user must keep the web app open during their own work windows. No device blocking.
- Camera analysis runs in the browser (MediaPipe, CPU delegate when WebGL or a GPU is not available). Video never leaves the device and images are not stored (principle 5). No camera frame is ever sent to a model: an ambiguous result (`monitor.ambiguous_confidence_below`) is treated as a soft signal and never becomes a fault.
- The camera is mandatory for a monitored block. The session screen turns it on automatically. If the permission is blocked the session does not start, the user is warned with the steps to allow it, and the block is handled as a late start.
- Camera monitoring requires a computer. A phone uses the checklist, the countdown and chat.
- Only hard signals can add fault points; soft signals only nudge and label.
- Only one monitoring session per user is active at a time. A second device attempting to start receives `session.already_active`.

## 2. Signals

| Signal | Class | Detection | Result |
| --- | --- | --- | --- |
| `late_start` | hard | Server-side: a monitored block began and no camera signal (first heartbeat of a camera session) arrived within `monitor.late_start_grace_minutes`; a session opened without a signal does not count. If an incident or outage covers the period, the fault is still emitted with `overlapsOutage` and rules waives it (`waived_system`), as for `heartbeat_lost` | Urgent message, possible fault |
| `heartbeat_lost` | hard | Server-side: no heartbeat for `monitor.heartbeat_missing_seconds` during a session (the browser cannot report its own closing); scored as fault type `camera_off` | Urgent message, possible fault |
| `camera_off` | hard | Client reports track ended or covered (frame variance near zero) | Urgent, possible fault |
| `no_face` | hard | No face for `monitor.no_face_seconds` | Urgent, possible fault |
| `tab_away` | hard | Visibility hidden or window blurred for `monitor.tab_away_seconds` | Urgent, possible fault |
| `looking_away`, `head_down`, `yawn`, `drowsy` | soft | Landmarks / blendshapes | Nudge and label only |
| `late_night` | soft | Web activity after bedtime (see routines) | Label |

Client sends a heartbeat every `monitor.heartbeat_interval_seconds` with filtered events at 2 to 5 fps (`monitor.camera_fps`); events contain type, timestamps and confidence, no images. Reduced fps on slow machines; paused during breaks.

The cut-offs are settings (`02-defaults.md`, ADR 0084):

- Covered camera: the frame variance is under `monitor.camera_covered_variance_below`. `camera_off` has no duration.
- Robustness (ADR 0085): a cover is reported once it has lasted `monitor.camera_covered_confirm_seconds` (an ended track at once). A `camera_off` or soft episode ends only after its condition has been absent for that long, so a flickering cut-off stays one episode.
- `looking_away`: the head turns left or right by more than `monitor.looking_away_yaw_degrees`.
- `head_down`: the head pitches down by more than `monitor.head_down_pitch_degrees`.
- `yawn`: the `jawOpen` blendshape is above `monitor.yawn_jaw_open_above`.
- `drowsy`: both eyes are closed (blink blendshape above `monitor.drowsy_eye_closed_above`) for `monitor.drowsy_seconds`.

`fault.detected` says when the signal ended (`signalEndedAt`), or null while it goes on; `fault.signal_ended` then follows with the end (ADR 0137): the next heartbeat after a lost one, the end the browser reports for its signal, the first camera signal or the block end for a late start, and the session end for anything still open. For a late start it also carries `block` (ADR 0101): the block's title, its start as `expectedAt`, and as `actualAt` the start of a session begun after the grace period and before the event, else null.

## 3. Urgent escalation

On a hard signal the monitor opens a **reason ticket** and an urgent message that escalates:

1. Web prompt on the session screen with quick reason buttons and a countdown of `monitor.urgent_chat_after_seconds`.
2. After `monitor.urgent_chat_after_seconds` without an answer, send a chat message through `notify`.
3. `fault.detected` is emitted when the ticket opens, so the fault exists in `pending_reason` from the first second and shows on the faults and penalties screen. After `monitor.urgent_silent_fault_after_seconds` without a reason, counted from the delivery of the urgent message, the ticket expires and the fault is recorded as silent. A question never delivered is never silent.

At most one urgent message per `monitor.urgent_min_gap_minutes` and none during pauses or breaks. A message the gap holds back is delayed, and the gap applied to it is never longer than the default. It is dropped, and its fault gets no points, when its sends keep failing for the silent delay while it is at the head of the user's queue, or when the ticket is as old as the default of `fault.min_answer_hours` (changing that setting does not move this limit). See ADR 0149. Reasons have per-type quotas per week (`reason.quota_per_week`); an honest reason weighs less than silence (scoring is in `rules`). The fault card, its reason quota and its evidence belong to `rules`; `monitor` only opens the ticket, emits `fault.detected` and closes the ticket (`reason.expired` is informational; `rules` times out a silent fault itself). After the ticket closes the user can still add a reason or evidence on the fault's card until the fault's deadline (`12-rules.md`); there is one place for that and it is not the session screen.

### Reason ticket state machine

`open` -> `answered` | `escalated` -> `expired`.

| From | Trigger | To |
| --- | --- | --- |
| (new) | hard signal | `open` (emit `fault.detected`) |
| `open` | user picks reason | `answered` (emit `reason.given`) |
| `open` | chat delay passes | `escalated` (chat message sent) |
| `escalated` | user answers | `answered` (emit `reason.given`) |
| `escalated` | silent delay passes | `expired` (emit `reason.expired`) |

## 4. Breaks and pauses

- A "Pause" button before restroom or water pauses monitoring for up to `monitor.break_max_minutes`, `monitor.breaks_per_day` per day. Exceeding either returns to normal monitoring.
- Pomodoro breaks, meal blocks and long breaks pause monitoring automatically.
- Special mode (sick, travel, holiday) suspends monitoring and penalties.

## 5. Platform outages and server-side history

The server records heartbeat history. A gap that overlaps an admin-declared incident, or a server or network outage detected by the platform (internal health log, within `monitor.outage_gap_margin_seconds`), is automatically `waived_system`; anything else is a fault the user can answer with a reason and evidence. Browser-reported clock values are advisory only.

## 6. Supervision levels (tapering)

`full` -> `no_camera` -> `checklist_only` -> `graduated`.

| From | Trigger | To |
| --- | --- | --- |
| `full` | `monitor.taper_clean_weeks` consecutive clean weeks and the user accepts the proposal | `no_camera` |
| `no_camera` | same | `checklist_only` |
| `checklist_only` | same | `graduated` (no monitoring; reports and optional reminders) |
| any | user asks for stricter | immediate |
| any | user asks for looser | next week or cycle (loosening lock) |

The bot proposes a step down; the user must agree. The graduated level keeps the history.

## 7. Offline check-ins and privacy

Offline tasks use chat check-ins (see `20-schedule.md`). Consent `camera` is required and is given in first-time setup (`40-identity-onboarding.md`).

## 8. Data

`heartbeat` (rolling, aggregated into `presence_interval` for history), `focus_event` (type, class, timestamps, confidence; no images), `reason_ticket`, `reason`, `break`, `monitoring_session`.

## 9. Events

Published: `monitor.session_started`, `monitor.session_ended`, `focus.signal_detected` (soft included), `fault.detected` (hard only), `fault.signal_ended`, `reason.given`, `reason.expired`, `urgent.sent`, `break.started`, `break.ended`, `supervision.level_changed`, `ask.supervision_taper` (question).

Consumed: `task.started`/`task.ended`/`session.*`, `special_mode.*`, `incident.declared`/`incident.ended`, `user.updated` (windows, consents), `routine.*` (pause for meals/sleep).

## 10. Acceptance

1. Given an active window and no heartbeat for 30 s, When the monitor checks, Then a reason ticket and an urgent message exist and `fault.detected` is emitted at once, so the fault is in `pending_reason`.
2. Given the user answers with a reason within 60 s, Then the ticket is `answered` and the fault is `recorded` with the honest multiplier, lighter than silence.
3. Given a yawn or head-down signal, Then no ticket and no fault, only a nudge.
4. Given two urgent signals within 5 minutes, Then one urgent message is sent.
5. Given a gap overlapping a declared incident, Then the fault is `waived_system`.
6. Given a second device starts monitoring, Then it is refused with `session.already_active`.
7. Given WebGL is unavailable, Then the camera analysis falls back to the CPU delegate and the end-to-end test still passes.
8. Given any run, Then no network request carries a video frame or a camera image.
9. Given the camera permission is blocked, When the user starts a monitored session, Then it does not start and the warning is shown; after the grace period a `late_start` signal exists.
10. Given a hard signal, Then the fault is visible in `pending_reason` on the faults and penalties screen before any reason is given.
