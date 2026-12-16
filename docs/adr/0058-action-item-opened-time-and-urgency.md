# 0058. Opened time, urgency and two more kinds of action item

- Status: accepted
- Date: 2026-12-16
- Issue: #850 (MW-326), gap B-10 in the web data map

## Context

The "To handle" card of the home screen shows when each item opened, marks urgent items and lists
a late task and a calendar that is not connected. `ActionItem` has no time, no urgency and no kind
for those two.

## Decision

- `ActionItemKind` gets `task_late` (owner `schedule`) and `calendar_not_connected` (owner `sync`).
- A new `ActionItemReport` is what an owner sends to `PUT /action-items`. It may carry `openedAt`
  and `urgent`; both are optional, so an owner that sends neither stays valid.
- `ActionItem`, what `GET /action-items` answers, requires both. `notify` fills them: `openedAt` is
  the owner's value, else the one already stored for the open item, else the time of the first
  report; `urgent` is the owner's value, else true for every kind except `setup_incomplete`.
- Title parameters stay raw values. A parameter ending in `Vnd` is integer VND and one ending in
  `Date` is an ISO date; the reader formats them for the user's locale.

## Consequences

- Readers of `ActionItem` see two new fields; nothing is removed.
- The opened time is held with the in-memory item list, so it restarts with `notify` unless the
  owner sends it.
