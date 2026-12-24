# ADR 0156: a wake photo carries its send time to `ai`

Status: accepted (2026-12-24). #1471.

## Context

`ai` closes a wake challenge to photos when its window ends. It judged this by the time it processed the photo, so a photo sent in time but delivered late was refused.

## Decision

- `GradePhotoRequest` gets an optional `sentAt`: the time the chat platform gives for the message, as `notify` already dates it (#1677). No other source is allowed. The route stays internal: the gateway refuses `/ai/wake` to browsers.
- `ai` uses it only to accept a photo after the window: it must lie inside the window (with one minute of clock difference before the challenge) and be at most 24 hours old. A missing or unreadable time changes nothing.

## Consequences

- Backwards compatible: without `sentAt` the behaviour is as before.
- It takes effect once `notify` sends the field.
