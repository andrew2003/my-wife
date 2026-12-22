# ADR 0132: Routes of the calendar connection screen

Status: accepted (2026-12-22). #1379.

## Context

The calendar connection screen (`/schedule/calendar`) shows the next automatic sync, the connected account, "Sync now", "Disconnect" and a table that compares the web with each calendar, per kind, with "Compare again". The routes for these were missing or had no contract schema, and "Sync now" returned the provider's error text.

## Decision

Additions to `packages/contracts/src/sync/api.ts`:

| Route | Schema |
| --- | --- |
| `GET /sync/calendar/status` | `CalendarStatusResponseSchema`: each provider gains `accountLabel` (nullable), and `nextAutoSyncAt` (nullable) is added beside them. Both are required fields |
| `POST /sync/calendar/now` | `SyncCalendarNowRequestSchema` (strict, `provider` optional), `SyncCalendarNowResponseSchema` (`provider`, `ok`, `at`; no error text) |
| `GET /sync/calendar/reconciliation`, `POST /sync/calendar/compare` | `CalendarReconciliationResponseSchema`, null when there is nothing to compare |
| `DELETE /sync/calendar/connections/:provider` | `DisconnectCalendarResponseSchema` |
| `POST /sync/link/start` | `returnTo`, optional, `CalendarReturnDestinationSchema` (`setup`, `calendar`) |
| Return from Google to `/schedule/calendar` | `CalendarScreenReturnQuerySchema` |

- `accountLabel` is the Apple ID. It is null for Google: reading the account address needs a new OAuth scope, which is an open owner question. No scope is added.
- `nextAutoSyncAt` is the last sync plus `sync.calendar_auto_interval_minutes`, not clamped to now.
- The table carries counts only. Cells cover the week of `calendar.week_start_day` in `calendar.time_zone`; `missing`, `extra`, `different`, `repaired` and `remaining` cover the whole horizon. `reminders` is null while reminders are off. An event whose entity is no longer scheduled has no kind, so it appears in the totals only.
- Compare only reads. It raises no action item and no message; the next sync replaces its result.
- Disconnect drops the calendar credentials of one provider and keeps the Sheets link. The Google token is not revoked at Google, because revoking ends the whole grant. The provider leaves the choice, even when `sync.calendar_providers` names it, until it is connected again (table `sync.disconnected_provider`).
- The return destination travels as a prefix of the OAuth `state`, which must equal the stored one. It selects one of two fixed pages.
- A failed or still differing provider links to `/schedule/calendar`. When that item opens, `notify` puts one message into Messages. No new route or event is needed: `notify` already receives the complete set of items. In quiet hours nothing is pushed to the chat and the next digest mentions the item.

## Consequences

- Breaking: the status answer has two new required fields, and the reconciliation and "sync now" answers have new shapes. No web code read the last two.
- The user's time zone and week start reach the table through an optional coordinator port; the deployed wiring of `sync` (MW-573) must supply it, else the registry defaults apply.
- "Sync now" for one provider reads the other chosen providers again without writing, so the table never compares their old result with a newer web. Their action items stay as their last sync left them.
- The set of action items is not sent while a chosen, connected provider has not been synced since the service started, because `notify` would close its problem and announce it a second time.
