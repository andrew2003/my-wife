# Identity and onboarding

Owner: `identity` (accounts, sessions, settings, consents, keys, the sign-in allowlist) with the gateway in front. First-time setup screens live in `apps/web` and call `identity`, `schedule`, `budget`, `notify` and `rules`.

## 1. Sign-in and the allowlist

- The only sign-in method is Google with a Gmail address. There is no magic link, no invitation link and no sample-account button.
- The admin keeps an **allowlist** of email addresses (`50-admin.md`). The verified address of the Google account is compared with the list whatever its domain (a Google account that is not `@gmail.com` is accepted if listed); one that is not on the list is refused with a plain message and no account is created. `identity.max_users` caps the number of allowlist entries. The first admin from the initial setup is added to the allowlist automatically.
- Sessions last `identity.session_ttl_days`. The gateway is the only external entry point and verifies the session.
- Google scope for Sheets and Calendar integration is the narrow `drive.file` scope plus Calendar events (see `41-sync.md`); that is a separate consent from sign-in.

Account state machine: `allowed` -> `onboarding` -> `active`; also `suspended` (admin).

| From | Trigger | To |
| --- | --- | --- |
| `allowed` | first Google sign-in with a listed address | `onboarding` (default settings created) |
| `onboarding` | every required setup item is complete and the commitment is signed | `active` |
| `onboarding` | the user signs in again before finishing | `onboarding`, resumed at the first incomplete step |
| `active` | admin suspends or removes the address from the allowlist | `suspended` |
| `allowed` / `onboarding` | admin removes the address from the allowlist | `suspended` |
| `suspended` | admin restores (or re-adds the address) | `active`, or `onboarding` if setup was never finished |

A suspended account keeps its penalty ledger; suspended and due penalties are never erased. The user cannot delete the account from the web.

## 2. Settings

`identity` stores the per-user settings table and publishes `user.updated` with a changed-keys list. Every business setting in `02-defaults.md` is a setting with a default and an owner service. Changes go through one function that classifies the change as tightening or loosening (the rule function lives in `rules`); loosening carries an `effective_from`. Each change is written to `audit_log`.

Settings include: time zone, locale (`vi`, `en`, default from `UI_LANGUAGE`), channel and quiet hours, week start day, supervision windows, routines, budget settings, look and forms of address, own chat commands. The change history is visible to the user.

Time zone change: every clock time the user set (blocks, routines, quiet hours, digests) keeps its clock value and is re-scheduled in the new zone; reminders, jobs and calendars are re-synced at once. The running week and the running cycle keep the closing instant they already had; the new zone applies from the next week.

## 3. Consents

Versioned consents with a text version: `camera` (face analysis in the browser), `wake_photo` (photo through chat and an LLM provider), `evidence` (title "Evidence files sent to your AI provider", description "Lets the app send evidence files you upload to your AI provider to be read."), `email` (forwarded bank mail), `bank` (reading transaction facts), `google_sync` (Sheets and Google Calendar), `apple_calendar_sync` (Apple Calendar through CalDAV, with an app-specific password).

`camera`, `email` and `bank` are **required**: they are given in first-time setup and cannot be revoked while the account is active. If the browser blocks the camera, a monitored session cannot start, the user is warned on the spot with the steps to allow it, and a monitored block that starts without a session is handled as a late start (`21-monitor.md`). `wake_photo` is required while the wake-up routine is at `commit` and is asked when the user raises wake-up to `commit`. `evidence` is asked on the first evidence upload. The sync consents are optional and revocable; revoking stops that feature at once.

## 4. Keys and tokens

LLM keys, Google tokens, the Apple app-specific password and the user's chat bot credentials (ADR 0022) are encrypted at rest (AES-256-GCM, master key from an environment variable, `key_id` per row for rotation), never returned by any API, never logged. A key is verified by a test call when saved.

## 5. Tenancy

Every table has `user_id` with PostgreSQL row-level security. A request carries the verified user id; services set it on the connection for each request.

## 6. Data the user can take out

There is no "download all my data" and no account deletion in the web (owner decision). What the user can export: budget history per week and per cycle, and the timetable, both to Google Sheets (`41-sync.md`).

## 7. First-time setup

Shown only on the first sign-in, and resumed if it was left unfinished; never shown again once the account is `active`. Each item is marked required or optional on the screen. Screens and fields are in `60-web.md` section 4.

1. **Language and tour:** choose `vi` or `en` (`vi` is preselected, so no action is needed); a tour of the seven tabs. The step is skippable (Q-0025).
2. **Schedule and budget:** one merged form (optional; unanswered questions use the standard templates below).
3. **Connections**, each with a real check:
   - The user's own chat bot (required): Telegram bot token and bot username, or Discord bot token, application id and public key; the bot sends the user a six-digit code (Telegram: after the user presses Start; Discord: in reply to `/link` without a code, after the user has set the Interactions Endpoint URL shown on the screen), the user types it in the web and the step passes when `notify` accepts it.
   - The LLM API key (required): the provider is recognized from the key and a test call must succeed. Nothing else is asked.
   - Time zone (required, prefilled from the browser).
   - Camera permission (required): passes when a preview frame is analysed on the device.
   - Google or Apple Calendar (optional).
4. **Bank mail** (required): the user commits that bank receipts arrive at the sign-in Gmail address; creates at least one `penalty_savings` account (the default kind of the first account) and one `spending` account with every field of `10-budget.md`; follows the Gmail forwarding guide to the per-user address (`11-ingest.md`); sends one test transaction per account. The step passes on facts only, with the commitment and the forwarding confirmation recorded: at least one `penalty_savings` and one `spending` account with every field, each with its test transaction read by `ingest`. Its four tasks are reported as separate setup items (commitment, accounts, forwarding confirmed, test read).
5. **Commitment:** review and sign the commitment contract; trial mode starts at the next week start (`12-rules.md` section 5).

Everything entered is stored once in the owning service and shown later on its editing screen; nothing is asked again.

Questions and defaults of step 2:

| Template | Questions | If unanswered |
| --- | --- | --- |
| Schedule | Fixed work or study hours, preferred wake-up time, sleep hours, best focus hours | Standard day template |
| Budget | Total budget per cycle, weeks per cycle, fixed expenses (free text, kept as a note on the budget sheet), bank in use (prefills the first account of step 4) | Standard category set split by sample ratios |

Meal times, recurring activities and a savings goal are not asked (Q-0025).

Routine levels at the start: sleep and meals at `track`; wake-up at `remind`, the user opts into `commit`.

Standard day template (every time editable):

| Time | Block | Type |
| --- | --- | --- |
| 06:00 | Wake up, check-in photo | routine |
| 06:00-07:30 | Hygiene, exercise, breakfast | routine |
| 07:30-07:45 | Pick the top three tasks | daily rhythm |
| 08:00-12:00 | Deep work in pomodoro sessions | work, monitored |
| 12:00-13:30 | Lunch and rest | routine, flexible |
| 13:30-17:30 | Work | work, monitored |
| 17:30-19:30 | Exercise, dinner | routine, flexible |
| 19:30-21:30 | Study or personal project | work, optional monitoring |
| 21:30-22:00 | Reflection, close the checklist | daily rhythm |
| 23:00 | Sleep | routine, fixed |

The standard budget category set follows the sample set in `10-budget.md` (food, fixed bills, transport, health and personal care, eating out, entertainment, small shopping, contingency fund, savings, future purchases, penalties).

## 8. Events

Published: `user.allowed`, `user.activated`, `user.updated`, `user.suspended`, `consent.granted`, `consent.revoked`, `llm_key.saved`, `llm_key.invalid`, `onboarding.step_completed`, `onboarding.completed`.

Consumed: `incident.*` (display), `channel.linked`, `trial.ended`. The setup checks consume no event: they read `budget` and `ingest` over internal REST (ADR 0082).

## 9. Acceptance

1. Given a Gmail address that is not on the allowlist, When the user signs in with Google, Then sign-in is refused and no account exists.
2. Given an account that is `active`, When the user signs in again, Then first-time setup is not shown.
3. Given a required setup item is incomplete, Then the account stays `onboarding` and the item is named on the screen.
4. Given a stored LLM key or bot token, Then no response contains it.
5. Given the browser blocks the camera, When a monitored session is started, Then it does not start and the user sees the warning with the steps to allow it.
6. Given two users, Then user A cannot read user B's rows even with a direct query using A's session (RLS test).
7. Given skipped schedule and budget questions, Then the standard templates are generated and editable.
8. Given the time zone changes on Wednesday, Then every block keeps its clock time, the running week closes at the instant it already had, and the next week closes at the end of its last day in the new zone.
