# 0067. Calendar connect from first-time setup

- Status: accepted
- Date: 2026-12-17
- Issue: #922 (MW-365)

## Context

Step 3 of the first-time setup connects Google or Apple Calendar and writes a test event. There was
no route for Apple, Google had no place to send the browser back to, and the web cannot be given a
result of a redirect without an agreed query. The Calendar events scope chosen earlier
(`calendar.events`) cannot create the dedicated calendar that spec 41 section 3 asks for.

## Decision

| Route                                   | Request                              | Answer                                      |
| --------------------------------------- | ------------------------------------ | ------------------------------------------- |
| `POST /sync/link/apple`                 | `AppleConnectRequestSchema`          | `AppleConnectResponseSchema`                |
| `GET /sync/link/google/callback`        | Google's `code`, `state` or `error`  | 302 to `/onboarding`, `CalendarSetupReturnQuerySchema` |

- The return address is `WEB_URL` plus a fixed path. No request value chooses the destination.
- The callback needs the session (the gateway adds the user), and the `state` must be the pending
  one of that user. Neither gateway nor sync logs the request.
- Apple error codes: `consent_required` (403), `invalid_credentials` (422, not 401, which the web
  reads as a lost session), `apple_unavailable` and `test_event_failed` (502).
- Nothing is stored unless the test event was written. Only the id of a Google calendar already
  created is kept, so a retry does not create a second one.
- The Google calendar link asks for `calendar.app.created` only: it creates the "My Wife" calendar
  and reads and writes events in it, and cannot see the user's other calendars.
- The test event has a fixed id and stays in the calendar; reconciliation ignores it.

## Consequences

- The OAuth client needs `<WEB_URL>/api/sync/link/google/callback` as a redirect URI.
- A later screen that links Google outside setup needs its own return destination, chosen from a
  fixed list, not from a URL.
- The development runner connects both calendars through offline stand-ins: Apple always, Google
  when no OAuth client is configured. Real Apple calls happen only in the deployed `sync` service.
