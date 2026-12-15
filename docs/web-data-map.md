# Web data map

Owner: `apps/web` (kept by the front-end lead). Spec: `docs/spec/60-web.md` section 12.

One table per screen of `docs/spec/60-web.md`. Each row is a value or action the locked design canvas (ADR 0023) shows on that screen, the gateway route it comes from, the `packages/contracts` schema and field, the owning service, and a status. A builder may not start a screen while a row of that screen has a blocking gap; the gap is fixed in a backend issue first. The web never invents, hard-codes or computes a value that is not in this map.

Mapped against `main` at commit `7c6da6d` (2026-12-15).

## How to read this file

### Gateway paths

The gateway (`services/gateway/src/app.ts`) is a proxy: it verifies the `mw_session` cookie and forwards `/api/*` with `x-user-id`. A route "exists at the gateway" only if the gateway forwards its path to the service that serves it.

| Gateway path | Forwarded to | Upstream path |
| --- | --- | --- |
| `/api/me` | answered by the gateway from identity `POST /sessions/verify` | none |
| `/api/ai/*`, `/api/notify/*`, `/api/ingest/*`, `/api/monitor/*` | ai, notify, ingest, monitor | prefix stripped (`/api/notify/inbox` is `GET /inbox`) |
| `/api/keys*`, `/api/models*`, `/api/chat*` | ai | unchanged |
| `/api/push*` | notify | unchanged |
| `/api/sync*` | sync | unchanged |
| `/api/budget*` | budget | unchanged |
| `/api/checklist*`, `/api/tasks*`, `/api/sessions*`, `/api/wake*`, `/api/weeks*`, `/api/templates*`, `/api/recurrences*`, `/api/timetable-sheet*`, `/api/timetable-rows*`, `/api/routines*`, `/api/days-off*`, `/api/sleep*`, `/api/special-modes*`, `/api/subtasks*` | schedule | unchanged |
| `/api/contracts*`, `/api/penalties*`, `/api/faults*`, `/api/appeals*`, `/api/rewards*` | rules | unchanged |
| anything else | identity | unchanged |

No `/api` path is public: every path needs a session (invitations are replaced by the sign-in allowlist, ADR 0024).

### Status codes

| Status | Meaning | Blocks the screen |
| --- | --- | --- |
| OK | Route exists, is forwarded, has a contract schema with the field | no |
| DERIVED | Formatting or selection of contract fields only (date format, filter, pick the first item); no business rule | no |
| C | Route exists but its response has no `packages/contracts` schema; the service returns a local type. Field checked in the service code. | yes (G-C1) |
| F | Route exists but the field is missing from the response | yes |
| R | No route | yes |
| G | Service route exists but the gateway does not forward it to that service | yes |
| Q | Canvas and spec disagree or are silent; owner question through the lead | yes, until answered |
| LOCAL | Browser-only value (camera permission, browser time zone, clock); no route by design | no |

Locale text (headings, help paragraphs, button labels) is not listed: it lives in the `vi` and `en` locale files and is checked by the parity gate.

## Shared: top bar and companion

Artboards: `TopBar`, `Companion`, `Main`, `DarkMode`, `Skin*`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Account initial, email, role | `GET /api/me` | `SessionResponseSchema` `user.email`, `user.role` | identity | OK |
| VI/EN switch (read) | `GET /api/me` | `UserSchema.locale` | identity | OK |
| VI/EN switch (save) | `PUT /api/profile/locale` | request schema missing | identity | C |
| Dark switch (read, save) | `GET`/`PUT /api/settings` | `GetSettingsResponseSchema`, `UpdateSettingRequestSchema`, key `appearance.mode` | identity | OK |
| Skin | `GET /api/settings` | key `appearance.skin` (`SkinSchema`) | identity | OK |
| "Sign out" in the account menu | none | none | identity | R (gap B-01) |
| Companion speech bubble text | `POST /api/ai/remarks` | request and response schemas missing | ai | C |
| Companion expression per state | `GET /api/settings` | keys `appearance.expression_set`, `appearance.expression_map` | identity | OK |
| To do badge count in the nav | `GET /api/notify/action-items` | `ActionItemsResponseSchema` `items.length` | notify | DERIVED |

## Sign-in (`/login`)

Artboard: `Login`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| "Sign in with Gmail" button (start Google sign-in) | `GET /api/auth/google` (what the web links to) | none | identity | G, R (gap B-02): identity only has `POST /auth/google`, the gateway requires a session on it, and there is no OAuth start or callback route |
| Signed-out state label | none | none | web | LOCAL |
| Not on the allowlist error | `POST /auth/google` error code | `ApiErrorSchema.code` | identity | C (gap B-02) |

## First-time setup (`/onboarding`)

Artboard: `Onboarding` (five steps).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Signed-in email in the header and step 4 | `GET /api/me` | `UserSchema.email` | identity | OK |
| Step list, required or optional tag, done state, "N required items left" | `GET /api/onboarding/checklist`, `GET /api/onboarding/progress` | response schemas missing | identity | C |
| Step 1: language choice | `PUT /api/profile/locale` | request schema missing | identity | C |
| Step 1: tour done or skipped | `POST /api/onboarding/steps` | `CompleteOnboardingStepRequestSchema` | identity | OK |
| Step 2: wake, sleep, work start and end, best focus window, cycle total, weeks per cycle, fixed expenses, bank in use | `POST /api/onboarding/setup-answers` | request schema missing | identity | C |
| Step 3: Telegram bot token and username, six-digit code, linked state | `POST`/`GET /api/notify/channels/telegram` | request and response schemas not used by the route (local types) | notify | C |
| Step 3: Discord bot token, application id, public key, six-digit code | none | none | notify | R (gap B-03) |
| Step 3: LLM key test call, detected provider | `POST /api/keys` | `SaveLlmKeyRequestSchema`; response schema missing | ai | C |
| Step 3: time zone (prefilled from the browser) | `PUT /api/settings` | key `calendar.time_zone` | identity | OK |
| Step 3: camera permission preview | browser | none | web | LOCAL; consent saved with `POST /api/consents` (`ConsentRequestSchema`) OK |
| Step 3: Google or Apple Calendar (optional) | `POST /api/sync/link/start` (Google); Apple none | `StartLinkRequestSchema`, `StartLinkResponseSchema` | sync | OK for Google; R for Apple (gap B-12) |
| Step 4: commitment that receipts arrive at the sign-in Gmail | none | none | identity or ingest | R (gap B-04) |
| Step 4: add bank accounts (bank, kind, account number, holder, account code, sender address, subject keyword, transfer memo pattern) | none | `BankAccountSchema` exists, no create route | budget, ingest | R (gap B-05) |
| Step 4: bank list shared with the budget sheet | `GET /api/sender-map` | `BankSenderMapResponseSchema` | identity | OK |
| Step 4: the user's forwarding address | none | `ForwardingAddressResponseSchema` exists, no route | ingest | R (gap B-06) |
| Step 4: Gmail forwarding confirmation code | `GET /api/ingest/forwarding/pending` | response schema missing | ingest | C |
| Step 4: start a test transaction, its state and hint per account | `POST /api/ingest/bank-mail-settings/:accountId/test`, `GET /api/ingest/bank-mail-settings` | response schemas missing | ingest | C |
| Step 5: commitment text to review | `GET /api/contracts/status` | `CommitmentContractSchema` only after signing; no preview of the unsigned contract | rules | F (gap B-07) |
| Step 5: "Sign and start the trial" | `POST /api/contracts/sign` | `SignContractRequestSchema`, `SignContractResponseSchema` | rules | OK |
| Finish setup | `POST /api/onboarding/finish` | response schema missing | identity | C |

## Home (`/`)

Artboard: `Dashboard`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Today's date and "Now HH:MM" | browser clock in `calendar.time_zone` | `GET /api/settings` key `calendar.time_zone` | identity | LOCAL, OK |
| Wheel rows: time, title, sub-line, state chip (done, not done, in progress, upcoming) | `GET /api/checklist?date=` | response wrapper missing; items follow `TaskSchema` `window.start`, `title`, `estimatedMinutes`, `kind`, `monitoringProfile`, `state` | schedule | C |
| Late by N minutes on a row | `GET /api/checklist` | no lateness field on `TaskSchema` | schedule | F (gap B-08) |
| "N/M tasks" and the progress bar | `GET /api/checklist` | count of `state` | schedule | DERIVED |
| Tap a row to mark it done | `POST /api/tasks/complete` | `CompleteTaskRequestSchema` | schedule | OK |
| Next up: block title, time range, with camera or not | `GET /api/checklist` | first future task with `monitoringProfile` not `none` | schedule | DERIVED |
| Next up: countdown | `GET /api/checklist` and the clock | `window.start` | schedule | DERIVED |
| "Start focus session" | `POST /api/tasks/start`, then navigation to the focus session | `StartTaskRequestSchema` | schedule | OK |
| Budget cycle: week N of M | `GET /api/budget/overview` | `BudgetOverviewResponseSchema` `weekIndex`, `cycle.weeks` | budget | OK |
| Budget cycle: cycle total | `GET /api/budget/overview` | no cycle total field (`plan.totalVnd` is internal) | budget | F (gap B-09) |
| Budget cycle: spent bar and weekly limit of this week | `GET /api/budget/overview` | no week total limit or week spent; only per category `weeklyLimitVnd`, `spentVnd` | budget | F (gap B-09) |
| To do card: count, area, time, title, action link | `GET /api/notify/action-items` | `ActionItemSchema` `ownerService`, `title`, `link`; no opened-at time | notify | F (gap B-10) |
| Companion bubble | see shared table | | ai | C |

## Schedule (`/schedule`)

Artboard: `Schedule` (tabs today, week, calendar, weekly review).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Calendar link status line (Google synced at HH:MM, Apple not connected) | `GET /api/sync/status`, `GET /api/sync/calendar/status` | `SyncStatusResponseSchema`; calendar status response schema missing (`ProviderResult` local) | sync | C |
| Today: date with the lunar date | `GET /api/checklist`; lunar none | `SolarLunarConversionRequestSchema` exists, no route | schedule | R (gap B-11) |
| Today: block time, title, note, chip | `GET /api/checklist?date=` | `TaskSchema` | schedule | C |
| Block details: time, repeat days, monitoring | `GET /api/timetable-rows` | local `TimetableRow` `start`, `end`, `repeatDays`, `monitored` | schedule | C |
| "Finished early" | `POST /api/tasks/:id/finish-early` | request and response schemas missing | schedule | C |
| "Ask for leave" with a reason | `POST /api/tasks/:id/leave` | request and response schemas missing | schedule | C |
| Undo of finish early or leave | none | none | schedule | R or Q (gap B-13) |
| Running block card and "Open focus session" | `GET /api/sessions/active` | local session view | schedule | C |
| Block details "Open in calendar" | none (link to the provider event) | no event URL in the calendar status | sync | F (gap B-12) |
| Fault points this week, "/ 10 points", clean weeks in a row | none | no weekly point total, threshold scale or clean streak in any response | rules | R (gap B-14) |
| Week tab: week label, per-day blocks with done or late state | `GET /api/weeks/current`, `GET /api/timetable-rows/day/:date`, `GET /api/days-off` | `ScheduleWeekSchema`; day and days-off responses local | schedule | C, and G for `/api/days-off` (gap B-15) |
| Calendar tab: month grid with solar and lunar days, all done or late per day | none | none | schedule | R (gap B-11) |
| Weekly review: tasks done, late, focus time, fault points, done per day, went well, watch out | `GET /api/weeks/:id/review` | response schema missing | schedule | C |
| Links: open timetable sheet, calendar connection | navigation | none | web | OK |

### Timetable sheet (`/schedule/timetable`)

Artboard: `Timetable`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Rows: start, end, name, type, monitoring, repeat days, locked, pending lowering | `GET /api/timetable-rows` | local `TimetableRow` | schedule | C |
| Type choices on the canvas: work, study, routine, break | | contract and spec: `task` or `routine_block` | schedule | Q (Q-A) |
| Monitoring choices on the canvas: none, without camera, camera on device | | spec and row: one `monitored` boolean | schedule | Q (Q-A) |
| Open a row ("Edit"), lock it, save | `POST /api/timetable-rows/:id/open`, `PUT /api/timetable-rows/:id` | schemas missing | schedule | C |
| Add a block | `POST /api/timetable-rows` | schema missing | schedule | C |
| Delete a block | none | none | schedule | R (gap B-16) |
| Cancel a pending lowering | `POST /api/timetable-rows/:id/cancel-pending` | schema missing | schedule | C |
| Problems box (overlap, completeness) with links to rows | none found as a read route | none | schedule | R (gap B-17) |
| Week tab: days of the week, block count per day, day off toggle | `GET`/`POST /api/days-off`, `DELETE /api/days-off/:date` | schemas missing | schedule | C, G (gap B-15) |
| Export to Google Sheets, export state, "Open sheet" link | none | none | sync | R (gap B-18) |

### Calendar connection (`/schedule/calendar`)

Artboard: `CalendarConnect`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Auto sync interval and next auto sync time | `GET`/`PUT /api/settings` | key `sync.calendar_auto_interval_minutes`; next run time not exposed | identity, sync | F for next time (gap B-12) |
| Google: status, account email, calendar name, last sync | `GET /api/sync/status`, `GET /api/sync/calendar/status` | `SyncStatusResponseSchema`; `ProviderResult.at`, `ok` local; no account email | sync | C, F (gap B-12) |
| Google: connect | `POST /api/sync/link/start` | `StartLinkRequestSchema`, `StartLinkResponseSchema` | sync | OK |
| Google: disconnect | none | none | sync | R (gap B-12) |
| Sync now (per provider) | `POST /api/sync/calendar/now` | schema missing | sync | C |
| Apple: Apple ID, app-specific password, connect and write a test event, status | none | none | sync | R (gap B-12) |
| What to sync (shared choice) | `GET`/`PUT /api/settings` | key `sync.calendar_content` | identity | OK |
| Reconciliation table: counts per kind for web, Google, Apple; mismatch note; "Reconcile again" | none | none | sync | R (gap B-12) |

### Focus session (`/schedule/focus`)

Artboard: `Focus`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| State label, block title and time range, monitoring kind | `GET /api/sessions/active` | local session view; `WorkSessionSchema` has no title | schedule | C |
| Pomodoro phase and remaining time on the server clock | `GET /api/sessions/:id` | local session view | schedule | C |
| Start | `POST /api/monitor/sessions/start` | `MonitorStartSessionRequestSchema`, `MonitorStartSessionResponseSchema` | monitor | OK |
| Pause, resume | `POST /api/monitor/breaks/start`, `/end` | `StartBreakRequestSchema` | monitor | OK |
| Finish | `POST /api/sessions/:id/stop`, `POST /api/monitor/sessions/:id/end` | schemas missing | schedule, monitor | C |
| Leave with a reason | `POST /api/tasks/:id/leave` | schema missing | schedule | C |
| Heartbeat and presence signal | `POST /api/monitor/heartbeat` | `HeartbeatRequestSchema` | monitor | OK |
| Distraction count, fault points of this session, session log | none | none | monitor | R (gap B-19) |
| Urgent prompt: open ticket and seconds left | `GET /api/monitor/tickets/open` (called by the current web) | no such monitor route | monitor | R (gap B-19) |
| Urgent prompt: reason choices and send | `POST /api/monitor/reasons` | `GiveReasonRequestSchema` | monitor | OK |
| Camera status and note | browser | none | web | LOCAL |
| "View faults and penalties" | navigation | none | web | OK |

## Budget (`/budget`)

Artboards: `Budget`, `BudgetPenalties` (tabs overview, transactions, unusual transactions, faults and penalties, debts, history).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Cycle dates and week N of M | `GET /api/budget/overview` | `cycle.firstDay`, `cycle.weeks`, `weekIndex` | budget | OK |
| Cycle total, spent in the cycle, left in the cycle | `GET /api/budget/overview` | none | budget | F (gap B-09) |
| This week spent and week limit | `GET /api/budget/overview` | none at week level | budget | F (gap B-09) |
| Penalty tile: amount, status, due date | `GET /api/penalties` | `ListPenaltiesResponseSchema` `penalties[].amountVnd`, `status`, `dueDate` | rules | OK |
| Category rows: name, priority tag, code | `GET /api/budget/overview` | `categories[].category.name`, `priority`, `shortCode` | budget | OK |
| Category rows: spent in the cycle / cycle amount, left in the cycle | `GET /api/budget/overview` | `category.cycleLimitVnd` OK; `spentVnd` and `remainingVnd` are for the week, not the cycle | budget | F (gap B-09) |
| Today's transactions: title, time, category, reconciliation note, amount | `GET /api/budget/overview` | `transactions[]` `memo`, `occurredAt`, `categoryId`, `reconciliationResult`, `amountVnd` | budget | OK |
| "Spent N today in K transactions" | `GET /api/budget/overview` | sum of today's `out` transactions | budget | F (gap B-09: totals come from the service) |
| Unknown expense: "Choose a category" | `POST /api/budget/transactions/:id/category` | request and response schemas missing | budget | C |
| Transactions tab: by day, week or cycle, list and summary | `GET /api/budget/overview` (current cycle only) | `transactions[]`; no totals per range | budget | F (gap B-09) |
| Unusual transactions: kind, title, sub-line, amount | `GET /api/budget/overview`, `GET /api/ingest/receipts/:id` | `AnomalyViewSchema` `id`, `kind`, `subjectRef`; no amount or time on the anomaly | budget, ingest | F (gap B-20) |
| Unusual: assign a category | `POST /api/budget/transactions/:id/category` | schema missing | budget | C |
| Unusual: confirm a new mail template | `POST /api/ingest/receipts/:id/confirm-template` | `ConfirmTemplateRequestSchema` | ingest | OK |
| Unusual: balance mismatch answer | `POST /api/budget/balance-snapshots` | `SubmitBalanceSnapshotRequestSchema` | budget | OK |
| Faults: summary tiles | `GET /api/faults`, `GET /api/penalties` | no weekly point total, tier or reason quota left | rules | F (gap B-14) |
| Faults: filter by state, card per fault (state, type, week, points, status) | `GET /api/faults` | `ListFaultsResponseSchema` `faults[].status`, `type`, `occurredAt`, `points`, `faultDeadline` | rules | OK |
| Faults: card fact line (what happened, block, interval) | `GET /api/faults` | only `signalRef` | rules | F (gap B-21) |
| Faults: reason and evidence in one action, upload state | `POST /api/faults/:id/answer` | request and response schemas missing | rules | C |
| Faults: accepted evidence per fault type (the evidence catalogue) | none | none | rules | R (gap B-22) |
| Weekly penalties list: week, status, amount, "View faults of the week" | `GET /api/penalties` | `PenaltyLedgerEntrySchema`; no week reference | rules | F (gap B-21) |
| Over-limit list: week, category, excess, deduction | `GET /api/budget/over-limit` | local `OverLimitItem` | budget | C |
| Rules in force: tiers, cap, signed date | `GET /api/contracts/status` | `CommitmentContractSchema.summary`; response wrapper local | rules | C |
| Reward: clean days N of M, unlocked date and amount | none (the current web calls `/api/rewards`, which does not exist) | none | rules | R (gap B-23) |
| Debts: kind, person, amount left, due, state | `GET /api/budget/debts` | `DebtListResponseSchema` `debts[]` | budget | OK |
| Debts: add | `POST /api/budget/debts` | `CreateDebtRequestSchema`; response local | budget | C |
| Debts: close or settle | none | none | budget | R (gap B-24) |
| History: past weeks and cycles (budget, spent, left, penalty) | none | none | budget | R (gap B-25) |
| History: export to Google Sheets and "Open sheet" | none | none | sync | R (gap B-18) |
| "Open budget sheet", "Edit in the budget sheet" | navigation | none | web | OK |

### Budget sheet (`/budget/sheet`)

Artboards: `BudgetSheet`, `BudgetSheetRules`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Cycle label, state, read-only flag | `GET /api/budget/sheet` | local `cycle`, `readOnly` | budget | C |
| Cycle and weeks: cycle total, split mode, week limits with dates, "move the rest to week 4", week check | `GET /api/budget/sheet` | no cycle section in the sheet; `budget.week_split` is a setting; no week-limit rows | budget | F, R (gap B-26) |
| Categories: name, code, priority, kind, cycle amount, managing account | `GET /api/budget/sheet?tab=categories` | local rows; cells `name`, `shortCode`, `priority`, `kind`, `cycleLimitVnd`, `account` | budget | C |
| Categories: edit name and amount | `POST /api/budget/sheet/cells` | `CellEditRequestSchema`, `CellEditResponseSchema` | budget | OK |
| Categories: edit code, priority, kind, account; add; delete | none (only `name` and `cycleLimitVnd` are editable) | none | budget | R (gap B-27) |
| Bank accounts: card per account with name, code, kind, bank, masked number, holder, categories it manages, amount per cycle | `GET /api/budget/sheet?tab=accounts` | local rows; no managed categories or amount per cycle | budget | C, F (gap B-05) |
| Bank accounts: add, edit, delete | none | none | budget | R (gap B-05) |
| Bank-mail settings per account: sender address, subject keyword, memo pattern, test state | `GET`/`PUT /api/ingest/bank-mail-settings/:accountId`, `POST .../test` | schemas missing | ingest | C |
| Rewards and penalties: tiers, weekly cap, deduction order, reward streak and amount | `GET`/`PUT /api/settings` | keys `fault.thresholds`, `penalty.weekly_cap_vnd`, `penalty.want_deduction_order`, `reward.clean_streak_days`, `reward.unlock_amount_vnd` | identity | OK |
| Rewards and penalties: locked for a signed cycle, "Edit for next cycle" | `GET /api/contracts/status` | wrapper local | rules | C |
| Unlock condition of the penalty savings fund | none (not a setting key; held by budget and the contract) | `CommitmentContractSchema.summary.penaltySavingsUnlock` read only | budget, rules | R for edit (gap B-28) |
| "Try: how many fault points?" calculator | none | none | rules | R (gap B-29); the web may not compute a penalty |
| Transfer list: item, account, amount, tolerance, code, status, VietQR | `GET /api/budget/transfers` | local `PlannedTransferRow` incl. `qrPayload` | budget | C |
| Checks box: problems with links | `GET /api/budget/plan/checks` | local `PlanChecks` | budget | C |
| Draft and sign the next cycle | `POST /api/budget/cycles/next-draft`, `POST /api/contracts/sign` | next-draft request and response local; `SignContractRequestSchema` | budget, rules | C, OK |

## Routines (`/routines`)

Artboard: `Routines`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Routine cards: name, time, level, pending change, commit settings | `GET /api/routines` | local; the gateway sends `/routines` to identity | schedule | C, G (gap B-15) |
| Raise or lower a level | `POST /api/routines/level-changes` | `RoutineLevelSchema` in the body; response local | schedule | C, G |
| Cancel a pending lowering | `DELETE /api/routines/level-changes/:routineId` | schema missing | schedule | C, G |
| Commit settings: check-in method, grace, fault weight, reminder lead | `PUT /api/settings` (`routine.commit.<routine>` per decision S8) | key is not in `SETTINGS` | identity | F (gap B-30) |
| Add, rename, delete a routine | none (routines are the starter set built from settings) | none | schedule | R (gap B-30) |
| Week strip per routine (done or missed per day) | none | none | schedule | R (gap B-31) |
| Morning challenge: prompt, confirmed time, on time, photo deleted | `GET /api/wake/today` | response schema missing | schedule | C |
| "I'm up" button | `POST /api/routines/checkins` | `RecordCheckinRequestSchema` exists but the route does not parse it | schedule | C, G |
| Routine faults summary (this week, last week) | `GET /api/faults` | filter by `type` | rules | DERIVED |
| "Open faults and penalties" | navigation | none | web | OK |

## Messages (`/inbox`)

Artboard: `Inbox`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Filters | `GET /api/notify/inbox?class=` | `InboxQuerySchema` | notify | OK |
| Bot messages: text, time, quick reply buttons | `GET /api/notify/inbox` | `InboxItemSchema` `messageKey`, `params`, `createdAt`, `question.options` | notify | OK |
| The user's own messages in the thread (sent from web, Telegram or Discord) | none | `InboxItemSchema` has no author or user text | notify, ai | F (gap B-32) |
| Send a message | `POST /api/chat/message` | `ChatMessageRequestSchema`, `ChatMessageResponseSchema` | ai | OK |
| Answer a quick reply | `POST /api/notify/questions/answer` (called by the current web) | `AnswerQuestionRequestSchema` exists; notify has no such route | notify | R (gap B-33) |
| Stickers from the active expression set | `GET /api/settings` | key `appearance.expression_set` | identity | OK for the set; Q-B for what a sent sticker is |
| `/` command autocomplete | `GET /api/notify/commands/suggest?q=` | response schema missing | notify | C |
| Empty state | none | none | web | LOCAL |

## To do (`/todo`)

Artboard: `Notifications`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Open item count | `GET /api/notify/action-items` | `items.length` | notify | DERIVED |
| Items already messaged on Telegram (count and per item) | none | none | notify | F (gap B-10) |
| Done today count | none | none | notify | F (gap B-10) |
| Filter by area | `GET /api/notify/action-items` | `ActionItemSchema.ownerService` | notify | DERIVED |
| Item: area, open since, title, detail, action label and link | `GET /api/notify/action-items` | `ownerService`, `title`, `link`, `dueAt`; no opened-at time, detail or action label key | notify | F (gap B-10) |
| Next digest preview | none | none | notify | R (gap B-10) |

## Settings (`/settings`)

Artboards: `Settings`, `Expressions`, `Character`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Look: skin | `GET`/`PUT /api/settings` | key `appearance.skin` | identity | OK |
| Forms of address: list, add, edit, delete, active | `GET`/`PUT /api/settings` | keys `persona.address_user`, `persona.self_reference`, `persona.wife_label` (`PersonaListSchema`) | identity | OK |
| Strictness slider | `GET`/`PUT /api/settings` | key `ai.persona_strictness` | identity | OK |
| Expression set and expression per state | `GET`/`PUT /api/settings` | keys `appearance.expression_set`, `appearance.expression_map` | identity | OK |
| Own commands: list (name, group, description, on or off) | `GET /api/ai/commands/custom` | `ListCustomCommandsResponseSchema` | ai | OK; on or off field F (gap B-34) |
| Own commands: create (two steps, three kinds), preview | `POST /api/ai/commands/custom`, `POST /api/ai/commands/custom/try` | `CustomCommandInputSchema` | ai | OK |
| Own commands: edit, switch on or off | none | none | ai | R (gap B-34) |
| Own commands: delete | `DELETE /api/ai/commands/custom/:name` | schema missing | ai | C |
| System commands: name, aliases, description, group | `GET /api/notify/commands/suggest` | response schema missing; aliases and groups not confirmed | notify | C |
| "Try a command" result | none | none | ai, notify | R (gap B-34) |
| Time zone: saved zone, choices | `GET`/`PUT /api/settings` | key `calendar.time_zone` | identity | OK |
| Time zone: what was re-synced after a change | `GET /api/settings/time-zone-switch` | response schema missing | identity | C |
| Browser time zone | browser | none | web | LOCAL |
| Quiet hours and digest times | `GET`/`PUT /api/settings` | keys `notify.quiet_hours`, `notify.morning_digest_time`, `notify.evening_digest_time` | identity | OK |
| Commitment (read-only): cycle, signed date, each part with a link | `GET /api/contracts/status` | `CommitmentContractSchema`; wrapper local | rules | C |
| Model and key: masked key, provider, current model, key valid | `GET /api/keys` | `LlmKeyViewSchema` `provider`, `model`, `valid`; response wrapper local | ai | C |
| Model and key: new key and test call | `POST /api/keys` | `SaveLlmKeyRequestSchema` | ai | C for the response |
| Models this key can use, tags, list updated at | none | none (catalog is internal to ai) | ai | R (gap B-35) |
| Chat channel: Telegram status | `GET /api/notify/channels/telegram` | response schema missing | notify | C |
| Chat channel: Discord status | none | none | notify | R (gap B-03) |
| Chat channel: "Send a test message" | none | none | notify | R (gap B-03) |
| Bank mail: forwarding address | none | `ForwardingAddressResponseSchema`, no route | ingest | R (gap B-06) |
| Bank mail: "N of M accounts read the test mail" | `GET /api/ingest/bank-mail-settings` | count of `testState`; schema missing | ingest | C |
| Calendars: Google and Apple status | `GET /api/sync/status`, `GET /api/sync/calendar/status` | see calendar connection | sync | C |
| Consents: list, revoke, camera blocked notice | `GET /api/consents`, `DELETE /api/consents/:kind`, browser permission | `ConsentListResponseSchema`; camera state LOCAL | identity | OK |
| Account: sign-in Gmail address | `GET /api/me` | `UserSchema.email` | identity | OK |
| Account: sign out | none | none | identity | R (gap B-01) |
| "Open first-time setup again" | navigation | none | web | OK |

## Contract and route problems that cut across screens

- **G-C1 (blocking):** most read routes the web needs return a service-local type and have no response schema in `packages/contracts`, so the web cannot use contract types and the route-contract test (`60-web.md` acceptance 7) cannot validate them. Routes: `GET /budget/sheet`, `/budget/transfers`, `/budget/plan/checks`, `/budget/over-limit`, `/bank-mail-settings`, `/forwarding/pending`, `/routines`, `/timetable-rows`, `/timetable-rows/day/:date`, `/days-off`, `/checklist`, `/weeks/current`, `/weeks/:id/review`, `/sessions/active`, `/sessions/:id`, `/wake/today`, `/sync/calendar/status`, `/channels/telegram`, `/commands/suggest`, `/onboarding/checklist`, `/onboarding/progress`, `/settings/time-zone-switch`, `/contracts/status`, `/keys`; and the request or response of `PUT /profile/locale`, `POST /remarks`, `POST /onboarding/setup-answers`, `POST /faults/:id/answer`, `POST /tasks/:id/finish-early`, `/leave`, `POST /budget/transactions/:id/category`, timetable row writes, `DELETE /commands/custom/:name`. Changing contracts needs an ADR.
- **Demo seed (blocking for parity):** the demo seed does not hold the canvas sample data (for example the canvas categories Food `AU`, Transport `DL`, Housing and bills `NH`, Eating out `AN` with their cycle amounts, the 16/11 to 13/12 cycle of 10.000.000 ₫, the six blocks of 28 November). The seed must be aligned, with a made-up bank account only, before value-by-value parity is possible (gap B-36).

## Backend gaps

Each gap must be closed by a backend issue that merges before the web issue of that screen starts.

| Id | Gap | Screens | Owner |
| --- | --- | --- | --- |
| B-01 | No sign-out route (end the session, clear `mw_session`) | top bar, settings | identity, gateway |
| B-02 | Google sign-in cannot start: the web links `GET /api/auth/google`, identity has only `POST /auth/google`, the gateway requires a session, and there is no OAuth callback route; error codes have no schema | sign-in | identity, gateway |
| B-03 | No Discord bot link (token, application id, public key, six-digit code) or status route; no "send a test message" route for any channel | setup, settings | notify |
| B-04 | No route to record the commitment that receipts arrive at the sign-in Gmail | setup step 4 | identity or ingest |
| B-05 | No route to add, edit or delete a bank account; the sheet accounts tab is read-only and lacks the managed categories and the computed amount per cycle | setup step 4, budget sheet | budget |
| B-06 | No route returns the user's forwarding address (`ForwardingAddressResponseSchema` exists unused) | setup step 4, settings | ingest |
| B-07 | No preview of the unsigned commitment before signing | setup step 5 | rules |
| B-08 | No lateness on a checklist task (minutes late) | home, schedule today | schedule |
| B-09 | Budget totals are missing: cycle total, cycle spent and left, week limit and week spent, per-category cycle spent and left, spent today and per day, week or cycle range | home, budget | budget |
| B-10 | Action items lack opened-at time, detail, action label key, "already messaged" flag; no done-today count and no next-digest preview | home, to do | notify |
| B-11 | No lunar date route (month grid and today's lunar date) | schedule | schedule |
| B-12 | Calendar connection lacks Apple connect, disconnect, account email, next auto sync time, event links and the reconciliation counts with "reconcile again" | schedule calendar connection, setup, settings | sync |
| B-13 | No undo of "Finished early" or "Ask for leave" (the canvas shows "Undo") | schedule | schedule, or owner question |
| B-14 | No weekly fault point total, tier reached, scale maximum, clean-week streak or reason quota left | schedule, budget faults | rules |
| B-15 | Gateway does not forward `/routines`, `/days-off` (and `/sleep`, `/special-modes`, `/subtasks`) to schedule; they reach identity and fail | routines, timetable sheet, schedule week | gateway |
| B-16 | No route to delete a timetable row | timetable sheet | schedule |
| B-17 | No read route for the timetable problems (overlap, completeness) with field links | timetable sheet | schedule |
| B-18 | No export to Google Sheets (timetable and budget history) and no sheet link | timetable sheet, budget history | sync |
| B-19 | Focus session lacks distraction count, session fault points, session log and the open urgent ticket (`/api/monitor/tickets/open` does not exist) | focus session | monitor |
| B-20 | An anomaly has no amount, time or title; the web would need one receipt call per anomaly | budget unusual transactions | budget |
| B-21 | A fault has no fact line (block, interval) and a penalty has no week reference | budget faults | rules |
| B-22 | No evidence catalogue (accepted evidence kinds per fault type) | budget faults | rules |
| B-23 | No reward route (clean days so far, reward unlocked, date, amount) | budget faults | rules |
| B-24 | No route to close or settle a debt | budget debts | budget |
| B-25 | No budget history (closed weeks and cycles with budget, spent, left, penalty) | budget history | budget |
| B-26 | Budget sheet has no cycle and weeks section: cycle total, split mode, per-week limits with dates, remainder to the last week, week check | budget sheet | budget |
| B-27 | Sheet edits only allow category `name` and `cycleLimitVnd`; code, priority, kind, managing account, add and delete are missing | budget sheet | budget |
| B-28 | No route to read or edit the unlock condition of the penalty savings fund | budget sheet | budget, rules |
| B-29 | No "try a point total" calculation route for the penalty tiers | budget sheet | rules |
| B-30 | Routines are a fixed starter set: no add, rename or delete, and the `routine.commit.<routine>` settings are not in the registry | routines | schedule, identity |
| B-31 | No per-day done or missed history for the routine week strip | routines | schedule |
| B-32 | The inbox does not hold the user's own messages, so the conversation cannot be shown | messages | notify, ai |
| B-33 | No route to answer a quick reply (`/api/notify/questions/answer` does not exist) | messages | notify |
| B-34 | Own commands cannot be edited or switched on and off; no "try a command" result route | settings | ai |
| B-35 | No route lists the models a key can use with the list update time | settings | ai |
| B-36 | Demo seed does not match the canvas sample data | all | budget, schedule, rules, notify |
| G-C1 | Response and request schemas missing in `packages/contracts` for the routes listed above (needs an ADR) | all | architect |

## Questions for the owner

- **Q-A:** The timetable artboard offers four block types (work, study, routine, break) and three monitoring choices (none, without camera, camera on the device). `00-final-decisions.md` and `20-schedule.md` (decisions S12 and S21) define a block as `task` or `routine_block` with one `monitored` flag. Which is right?
- **Q-B:** The messages artboard offers stickers from the active expression set. Is a sticker a chat message the bot stores and answers, or a local decoration only?
