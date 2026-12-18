# Web data map

Owner: `apps/web` (kept by the front-end lead). Spec: `docs/spec/60-web.md` section 12.

One table per screen of `docs/spec/60-web.md`. Each row is a value or action the locked design canvas (ADR 0023) shows on that screen, the gateway route it comes from, the `packages/contracts` schema and field, the owning service, and a status. A builder may not start a screen while a row of that screen has a blocking gap; the gap is fixed in a backend issue first. The web never invents, hard-codes or computes a value that is not in this map.

Mapped against `main` at commit `7c6da6d` (2026-12-15); each screen section names the commit it was last re-checked against.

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

Artboards: `TopBar`, `Companion`, `Main`, `DarkMode`, `Skin*`, `Theme*`, `AppDark`. Top bar rows re-checked against `main` at `bb42fcb` for MW-264 (#662).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Logo mark and "My Wife" link to Home | private art (`/art/<key>`, `MASCOT_ART_DIR`); name from locale | none | web | LOCAL |
| Seven tabs: Home, Schedule, Budget, Routines, Messages, To do, Settings; active tab | navigation; active tab from the path | none | web | DERIVED (`/todo` has no page yet, see MW-264 notes) |
| Account initial on the avatar button and in the menu | `GET /api/me` | `SessionResponseSchema` `user.email` | identity | DERIVED (Q-C answered A: first letter of the email) |
| Account display name in the menu ("Anh" on the canvas) | none | `UserSchema` has no name | identity | not shown (Q-C answered A: email only) |
| Account email in the menu | `GET /api/me` | `SessionResponseSchema` `user.email` | identity | OK |
| Signed-in state chip ("Signed in · sample account" on the canvas) | `GET /api/me` | `user.state` | identity | not shown (Q-C answered A) |
| "Account settings" in the account menu | navigation to `/settings` | none | web | OK |
| Role (admin entry) | `GET /api/me` | `UserSchema.role` | identity | OK (Q-E answered A: "Admin" link in the account menu, admins only) |
| VI/EN switch (read) | `GET /api/me` | `UserSchema.locale` | identity | OK |
| VI/EN switch (save) | `PUT /api/profile/locale` | `UpdateLocaleRequestSchema`, `UpdateLocaleResponseSchema` | identity | OK |
| Dark switch (read, save) | `GET`/`PUT /api/settings` | `GetSettingsResponseSchema`, `UpdateSettingRequestSchema`, key `appearance.mode` (`ThemeModeSchema`: `light`, `dark`, `system`, default `system`) | identity | OK |
| Dark switch icon while the mode is `system` | browser `prefers-color-scheme` | none | web | LOCAL |
| Skin | `GET /api/settings` | key `appearance.skin` (`SkinSchema`) | identity | OK |
| "Sign out" in the account menu | `POST /api/auth/sign-out` (gateway ends the session and clears `mw_session`) | no body used | identity, gateway | OK (B-01 closed by #782) |

The `TopBar` artboard has no count badge on any tab; the earlier row "To do badge count in the nav" is removed because it is not on the canvas.

### Companion panel (MW-265, #663)

Artboard: `Companion` (300 px wide: speech bubble above the full-length character of the active skin, halo behind, slow float). It sits beside `main` on Schedule (every tab), Calendar connection, Budget (every tab), Routines, Messages, To do and Settings. It is **not** on Home (Home has its own character), Timetable sheet, Budget sheet, Focus session, First-time setup or Sign-in. Rows re-checked against `main` at `b3646b2`.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Speech bubble text | `POST /api/ai/remarks` (request `{ screen, facts, locale }`) | request and response schemas missing; the web redeclares `RemarkResponseSchema` in `apps/web/lib/companion.ts` (`data.text`, `data.source`) | ai | C (G-C1, issue #787) |
| Speech bubble text in the demo | same | same | ai | bug #785: the fake provider echoes the request JSON, so the bubble shows `{"screen":…}` |
| Facts sent with the remark (the canvas bubbles quote numbers, for example "10% of the week limit") | per-screen routes of each screen issue | per screen | per screen | DERIVED; this issue sends `facts: {}`, each screen issue adds its own facts from its mapped values |
| Character art: full-length figure of the active skin, light or dark | private art `/art/<key>` (`MASCOT_ART_DIR`); keys `dress-full` (navy), `hanfu-full`, `silver-full`, `street-full`, dark files `<key>-dark` | none | web | LOCAL; fallback without art as in `private-art.test.ts` |
| Active skin | `GET /api/settings` | key `appearance.skin` (`SkinSchema`) | identity | OK |
| Light or dark | `GET /api/settings` | key `appearance.mode` (`ThemeModeSchema`) | identity | OK |
| Bubble while the remark loads | none | none | web | LOCAL (Q-F answered A: typing dots) |

The earlier row "Companion expression per state" (`appearance.expression_set`, `appearance.expression_map`) is removed from the companion: the `Companion` artboard shows the full-length skin figure, never an expression. The expression keys stay mapped on the screens that show expressions (Home reactions, Messages stickers, Settings expressions).

### Shared components (MW-265, #663)

Cards, tabs, locked rows, bounded scroll areas and typed inputs carry no data of their own: every value inside them is mapped on the screen that uses them. Lock state (open or locked row), the selected tab and scroll position are browser state (LOCAL) and are never saved. Canvas patterns the components reproduce:

| Component | Canvas source | Pattern |
| --- | --- | --- |
| Card | `.mw-card` (every screen) | radius 26 px, padding 22 px, `--mw-card` fill, `--mw-line` border, gap 12 px; at 820 px and below padding 16 px, radius 20 px. Hero card uses `--mw-hero` with white text |
| Tabs | `role="tablist"` on Schedule, Budget, Budget sheet, Timetable | pill track (padding 4 px, radius 999 px, `--mw-chip`, `--mw-line` border), tab 44 px high, padding 0 18 px, 600 13 px, selected tab `--mw-primary` fill; the track **wraps** to more rows on narrow widths (radius 20 px at 820 px and below), it never scrolls sideways |
| Bounded scroll area | every list with `max-height` and `tabindex="0"` (Budget 10 lists, Budget sheet 3, Dashboard, Focus, Inbox, Notifications, Settings 5, Timetable 2) | own vertical scroll bar, focusable, `aria-label` "<list name>, scroll to see more" from the locale files, max height set by the screen |
| Wide table | `.mw-table` (Timetable, Budget sheet, Focus) | `overflow-x: auto` and `overflow-y: auto` inside the card, max height 420 px; the page never scrolls sideways |
| Locked row | `.mw-tr` rows on Timetable and Budget sheet | every field `disabled` while locked; an "Edit" button (`aria-pressed=false`, surface fill) opens the row and turns into "Lock" (`aria-pressed=true`, primary fill); "Delete" is disabled (opacity 0.4) while locked; a new row is added open |
| Typed inputs | `.mw-in` | 44 px high, radius 14 px, `--mw-line2` border (darker per Q-D A), `--mw-surface` fill, 500 14 px; time `type="time"`, date `type="date"`, choice `select`, money `type="text" inputmode="numeric"` that keeps digits only (integer VND) with the unit "(₫)" in the label, shown as `2.500.000 ₫` when read-only |

## Sign-in (`/login`)

Artboard: `Login` (signed-out header: logo, "My Wife", "Not signed in" chip, VI/EN switch, dark switch; then the full-length navy character with halo and a fixed speech bubble, and one card with heading, one paragraph and one "Sign in with Gmail" button). No top bar tabs, no account menu, no companion panel. Every other path sends a visitor without a session here. Rows re-checked for MW-266 (#664).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| "Sign in with Gmail" button (full-page navigation, disabled after the click) | `GET /api/auth/google` through the web `/api` proxy | none (302 to Google, sets the `mw_oauth` cookie) | identity, gateway | OK |
| Google callback (not called by web code): verify, set `mw_session`, redirect | `GET /api/auth/google/callback` through the web `/api` proxy | `GoogleCallbackQuerySchema` (query) | identity, gateway | OK |
| Where the callback sends the user: Home for `active`, first-time setup for `onboarding` | callback redirect | `UserSchema.state` | identity | OK |
| Alert line: not on the list, account locked, Google cancelled or failed (also any unknown code) | callback redirect to `/login?error=` | `SignInErrorCodeSchema` | identity | OK |
| Alert line: service unavailable | `GET /api/me` unreachable or 5xx while `/login` renders | none | gateway | OK |
| Already signed in on `/login` | `GET /api/me` | `SessionResponseSchema` `user.state` | identity | OK (redirect to `/` or `/onboarding`) |
| "Not signed in" chip | none | none | web | LOCAL |
| VI/EN switch while signed out | web `/locale?lang=` (cookie `mw_locale` only) | none | web | LOCAL |
| Dark switch while signed out | cookie `mw_mode` only | `ThemeModeSchema` values | web | LOCAL |
| Skin while signed out | none: always `navy`, whatever `mw_skin` says (`docs/decisions.md`) | `SkinSchema` values | web | LOCAL |
| Speech bubble text | none: locale text, not a remark | none | web | LOCAL |
| Logo and full-length navy character (light and dark) | web `/art/logo`, `/art/dress-full`, `/art/dress-full-dark`, served without a session (every other key needs one) | none | web | LOCAL |

## First-time setup (`/onboarding`)

Artboard: `Onboarding` (five steps). Own header (logo, "My Wife", signed-in chip, "Shown only on your first sign-in" chip), no top bar tabs, no VI/EN or dark switch, no shared companion panel: the setup screen has its own aside with a fixed bubble per step above the full-length navy character. Always the navy look (Q-0025). Shell, steps 1 and 2 re-checked against `main` at `dbc6d8f` for MW-267 (#665); step 3 rows re-checked against `main` at `6f3dff4` for MW-268 (#666); step 4 and 5 rows re-checked against `main` at `10e5e32` for MW-269 (#667).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Signed-in chip "Signed in · {email}" in the header (and the address in step 4) | `GET /api/me` | `SessionResponseSchema` `user.email` | identity | OK |
| Who sees the screen: `onboarding` stays, `active` goes to Home | `GET /api/me` | `UserSchema.state` | identity | OK |
| Step to open on arrival (resume) | `GET /api/onboarding/progress` | `items[].step` and `status`: the first step with a `pending` item (`tour` 1, `qa_templates` 2, `connect_channel`/`llm_key`/`time_zone`/`notifications_camera_install`/`do_not_disturb` 3, `mail_forwarding` 4, `sign_contract` 5), else 5. `resumeStep` is not used: it orders `do_not_disturb` after `mail_forwarding` | identity | DERIVED |
| Step buttons 1 to 5: label, Required or Optional tag | none: fixed by `60-web.md` section 4 (1 and 2 optional, 3 to 5 required); labels from locale | none | web | LOCAL |
| Step buttons: current step | browser state | none | web | LOCAL |
| Step buttons: done number (green) | `GET /api/onboarding/progress` | `items[].status` of the step's items (above): optional item `done` or `skipped`, required item `done` | identity | DERIVED |
| "Step n/5 · optional step, can be skipped" / "required step" | same fixed table | none | web | LOCAL |
| "N required items left" (steps 3 and 4 only) | `GET /api/onboarding/progress` | `missing` within the step; checklist detail `GET /api/onboarding/checklist` has no response schema | identity | DERIVED for the count; C for the checklist (#666, #667) |
| Bubble text per step | none: locale text from the artboard, not a remark (as on Sign-in) | none | web | LOCAL |
| Full-length navy character, light or dark | private art `/art/dress-full`, `/art/dress-full-dark` | none | web | LOCAL |
| Light or dark | `GET /api/settings` (server request context) | key `appearance.mode` (`ThemeModeSchema`) | identity | OK |
| Skin | none: always navy, whatever `appearance.skin` says | `SkinSchema` values | web | LOCAL |
| Step 1: which language button is pressed (Vietnamese preselected) | `GET /api/me` | `UserSchema.locale` | identity | OK |
| Step 1: pick a language (whole screen switches at once) | `PUT /api/profile/locale` | `UpdateLocaleRequestSchema`, `UpdateLocaleResponseSchema` | identity | OK |
| Step 1: seven tour cards (name and one line each) | none: locale text from the artboard | none | web | LOCAL |
| Step 1: "Continue" (tour done) or "Skip this step" (tour skipped) | `POST /api/onboarding/steps` `{ step: "tour", skipped }` | `CompleteOnboardingStepRequestSchema`, `CompleteOnboardingStepResponseSchema`; refusal 503 `identity.event_unavailable` | identity | OK |
| Step 2: wake-up time, bedtime | `POST /api/onboarding/setup-answers` | `SetupAnswersRequestSchema` keys `routine.wake.time`, `routine.sleep.start` (`TimeOfDaySchema`) | identity | OK (#906) |
| Step 2: work or study start and end | same | keys `schedule.work_start`, `schedule.work_end` | identity | OK (#906) |
| Step 2: best focus from and to | same | keys `schedule.best_focus_start`, `schedule.best_focus_end` | identity | OK (#906) |
| Step 2: budget per cycle | same | key `budget.cycle_total_vnd` (integer VND, 0 means not given) | identity | OK (#906) |
| Step 2: weeks per cycle | same | key `budget.cycle_weeks` (positive integer) | identity | OK (#906) |
| Step 2: fixed costs (free text, shown later as a note on the budget sheet) | same | key `budget.fixed_costs_note` (at most 500 characters) | identity | OK (#906) |
| Step 2: bank in use (prefills the first account of step 4) | same | key `budget.first_account_bank` (at most 100 characters) | identity | OK (#906) |
| Step 2: refusal of an answer | same | 400 `identity.invalid_setting` | identity | OK |
| Step 2: values shown when the user comes back | `GET /api/settings` | `GetSettingsResponseSchema` `values[key]` for the ten keys; shown only when it differs from `SETTINGS[key].default` of `packages/contracts`, else the field is empty | identity | DERIVED |
| Step 2: placeholder of budget per cycle ("10.000.000 ₫") | `GET /api/settings` | key `budget.default_cycle_total_vnd`, formatted as VND | identity | OK (ADR 0066) |
| Step 2: placeholder of weeks per cycle ("4") | `GET /api/settings` | key `budget.cycle_weeks` | identity | OK |
| Step 2: placeholders of fixed costs and bank | none: locale text | none | web | LOCAL |
| Step 2: "Continue" (answers saved, standard templates for the blanks) or "Skip this step" (nothing saved) | `POST /api/onboarding/setup-answers` (only when at least one answer changed), then `POST /api/onboarding/steps` `{ step: "qa_templates", skipped }`; schedule (#908) and budget (#907) build the timetable and the first cycle draft from the event | as above | identity, schedule, budget | OK |
| Step 3: "Done x/5, required y/4" line under the heading | `GET /api/onboarding/progress` | `items[]` for `connect_channel`, `llm_key`, `notifications_camera_install`, `time_zone`; the calendar counts when `GET /api/sync/calendar/status` (`CalendarStatusResponseSchema`) has `google.connected` or `apple.connected` | identity, sync | OK (ADR 0070) |
| Step 3: row tick and green row per item; "Checked" label on its button | same | `items[].status` `done` with `checked` true | identity | OK: `connect_channel` and `llm_key` carry `checked` true (from notify and ai); `time_zone` is a recorded step, so its `checked` is false and the tick follows `status` `done` |
| Step 3: "N required items left" pill, Continue hidden while any required item of step 3 is open | same | `missing` filtered to the step 3 items | identity | DERIVED (`STEP_ITEMS[3]` in `apps/web/lib/onboarding.ts`) |
| Step 3 chat: Telegram or Discord choice; current choice and linked state on return | `GET /api/notify/channels/telegram`, `GET /api/notify/channels/discord` | `TelegramChannelStatusResponseSchema`, `DiscordChannelStatusResponseSchema` (`connected`, `linked`, `botUsername` / `applicationId`) | notify | OK |
| Step 3 chat: "Where to create the bot" info row with the BotFather or Developer Portal link | none: fixed external links from the artboard | none | web | LOCAL |
| Step 3 chat: Telegram token and bot username, "Send a test message" | `POST /api/notify/channels/telegram` `{ botToken, botUsername }` | `ConnectTelegramBotRequestSchema`; 201 `ConnectTelegramBotResponseSchema` `{ botUsername }`; 400 `notify.invalid_bot` | notify | OK |
| Step 3 chat: Discord token, application id, public key, "Send a test message" | `POST /api/notify/channels/discord` `{ botToken, applicationId, publicKey }` | `ConnectDiscordBotRequestSchema`; 201 `ConnectDiscordBotResponseSchema` `{ applicationId, interactionsUrl }`; 400 `notify.invalid_bot` | notify | OK |
| Step 3 chat: "Bot is valid … I send a test message with a 6-digit code"; code field; "Confirm code"; "Your bot is connected" | `POST /api/notify/channels/telegram/confirm`, `POST /api/notify/channels/discord/confirm` `{ code }` | `ConfirmChannelRequestSchema`, `ConfirmChannelResponseSchema`; errors `notify.invalid_code`, `notify.code_expired`, `notify.too_many_attempts`, `notify.event_unavailable` (ADR 0068) | notify | OK |
| Step 3 chat: Do Not Disturb explanation (Q-0014 point 9 K) | none: locale text | none | web | LOCAL; placement and wording proposed in L-7 |
| Step 3 key: key field, "Test call" | `POST /api/keys` `{ apiKey }` | `SaveLlmKeyRequestSchema`, `SaveKeyResponseSchema` (`packages/contracts/src/identity/api.ts`) | ai | OK |
| Step 3 key: result "Provider: Anthropic. This key can use 4 models, I picked the default" | same | `data.key.provider` (`LlmProviderSchema`, label from locale), `data.models.length`, `data.key.valid` (false is a refused key) | ai | OK; the demo answers its made-up key only (B-63) |
| Step 3 key: refusal (unknown provider, refused key, secrets store down) | same | 422 `ai.provider_unknown`, `key.valid` false, 503 `ai.secrets_unavailable`, 400 `ai.invalid_request`, 500 `ai.key_save_failed` | ai | OK |
| Step 3 time zone: preselected choice (Vietnam · UTC+7 or another zone prefilled from the browser) | `GET /api/settings` plus browser `Intl` zone | key `calendar.time_zone` | identity | OK, LOCAL |
| Step 3 time zone: "Confirm time zone" saves the zone | `PUT /api/settings` `{ key: "calendar.time_zone", value }` | `UpdateSettingRequestSchema`, `UpdateSettingResponseSchema`; 400 `identity.invalid_setting` for an unknown zone | identity | OK (ADR 0070): while the account is `onboarding` the save also records the `time_zone` item, even with an unchanged value; 503 `identity.event_unavailable` when it cannot be announced |
| Step 3 calendar (optional): Google or Apple choice | none | none | web | LOCAL |
| Step 3 calendar: Google "Connect and write a test event" | `POST /api/consents` `{ kind: "google_sync" }`, then `POST /api/sync/link/start` `{ target: "calendar" }`; Google returns to `/onboarding?step=3&calendar=google&result=connected\|failed&reason=` | `StartLinkRequestSchema`, `StartLinkResponseSchema` `authorizationUrl`; `CalendarSetupReturnQuerySchema`; connected state `GET /api/sync/calendar/status` `google.connected` (`CalendarStatusResponseSchema`) | sync | OK (ADR 0067) |
| Step 3 calendar: Apple ID, app-specific password, connect and test event | `POST /api/consents` `{ kind: "apple_calendar_sync" }`, then `POST /api/sync/link/apple` `{ appleId, appPassword }` | `AppleConnectRequestSchema`, `AppleConnectResponseSchema`; 422 `invalid_credentials`, 502 `apple_unavailable` or `test_event_failed`, 403 `consent_required`; connected state `GET /api/sync/calendar/status` `apple.connected` | sync | OK (ADR 0067) |
| Step 3 camera and notifications: "Grant permission", live preview, then saved | browser `getUserMedia` (preview never leaves the device); once a preview frame is analysed on the device, `POST /api/consents` `{ kind: "camera", textVersion: 1 }` | `ConsentRequestSchema`; `ConsentGrantResponseSchema` `consent` (ADR 0071) | identity | LOCAL; OK; 409 `identity.consent_text_outdated` |
| Step 3 notifications half of the same button | browser `Notification.requestPermission`, then `POST /api/push/subscriptions` | `GET /api/push/public-key` first; `PushPublicKeyResponseSchema`, `PushSubscriptionRequestSchema`, `PushSubscriptionResponseSchema`; 503 `notify.push_unavailable` without keys (ADR 0069) | notify | OK (ADR 0069) |
| Step 3 service worker the push subscription registers (`/sw.js`, no user-facing text) | none: served by the web app | none | web | LOCAL |
| Step 3 key row after a reload: tick and "Checked", no result text (L-8: the model count comes only from the test call) | `GET /api/onboarding/progress` | `items[].status` of `llm_key` | identity | OK |
| Step 3 "Continue" | `POST /api/onboarding/steps` `{ step: "do_not_disturb" }` (L-7), then step 4 | `CompleteOnboardingStepRequestSchema` | identity | OK |
Step 4 and 5 rows re-checked against `main` at `10e5e32` for MW-269 (#667). Step 4 has four numbered tasks on the artboard (1 commitment, 2 bank accounts, 3 Gmail forwarding, 4 test transaction), each with a ring that turns green; the footer pill counts the open ones of the four.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Step 4: the sign-in address in task 1 ("… must arrive at **{email}**") | `GET /api/me` | `SessionResponseSchema` `user.email` | identity | OK |
| Step 4 task 1: "Press to commit" / "I have committed" (`aria-pressed`), ring green; the line under the button says that committing means agreeing to let the assistant receive forwarded bank mail and read the transaction data | `POST /api/onboarding/steps` `receipt_email_commitment`, and `POST /api/consents` `{ kind: "email", textVersion: 1 }` and `{ kind: "bank", textVersion: 1 }` (Q-0026 2B); status in `GET /api/onboarding/progress` | `CompleteOnboardingStepRequestSchema`; `ConsentRequestSchema`, `ConsentGrantResponseSchema` (409 `identity.consent_text_outdated`) | identity | OK (ADR 0074) |
| Step 4: ring per task and "N required items left" pill (four tasks) | `GET /api/onboarding/progress` | items `receipt_email_commitment` (task 1) and `forwarding_confirmation` (task 3), both self-declared (ADR 0074), `bank_accounts` (task 2) and `mail_forwarding` (task 4, test read), both checked (ADR 0082). The web does not count `bank_accounts` yet | identity | OK |
| Step 4 task 2: account tabs "Account n · {kind} · complete/missing", "+ Add account", the status line (penalty savings missing, spending missing, a field missing, all complete) | `GET /api/budget/accounts` | `BankAccountListResponseSchema` `accounts[]` | budget | OK (ADR 0076) |
| Step 4 task 2: placeholder accounts of the first cycle draft | none shown: only the demo seed asks budget for them (`sampleAccounts`), with the made-up details of `sampleBankDetails` in `bank-accounts.ts` | `PublicBankAccountSchema` | budget | Placeholders must never appear as entered accounts: step 4 starts with two empty tabs (penalty savings, spending) as drawn |
| Step 4 task 2: create, edit and delete an account: kind (default `penalty_savings` for the first, `spending` for the second), nickname, account code (2 to 4 letters), full account number, holder name | `POST /api/budget/accounts`, `PUT /api/budget/accounts/:id`, `DELETE /api/budget/accounts/:id` | `CreateBankAccountRequestSchema`, `UpdateBankAccountRequestSchema`, `BankAccountResponseSchema`, `DeleteBankAccountResponseSchema` | budget | OK (ADR 0076) |
| Step 4 task 2: bank select (15 banks and "Other bank (type the name)", prefilled from setup answer `budget.first_account_bank` when the name matches) | none: the `BANKS` constant of `packages/contracts`; prefill value from `GET /api/settings` `values["budget.first_account_bank"]` | `Bank` `name`, `bin` for `bankBin` | contracts, identity | OK for listed banks (ADR 0075); the typed bank is question Q-AN |
| Step 4 task 2: bank's sender address and subject keyword | ingest `PUT /api/ingest/bank-mail-settings/:accountId` takes `senderAddress`, `expectMail`; the subject keyword stays on the budget account | `SaveBankMailSettingRequestSchema`, `BankMailSettingResponseSchema`; 422 `unknown_sender` with `details.field` (ADR 0079); `BankAccountSchema.mailSender`, `mailSubjectKeyword` | budget, ingest | OK (ADR 0079) |
| Step 4 task 2: "Transfer memo pattern with code" (for example "MW AU"), read-only: the code the system issued for the account (Q-0026 1C) | none yet | the issued funding code is in no route response | budget | R: waits on MW-465 (#1092) |
| Step 4 task 3: the user's own forwarding address and "Copy" | `GET /api/ingest/forwarding/address` | `ForwardingAddressResponseSchema`; created at the first read (ADR 0073) | ingest | OK |
| Step 4 task 3: five Gmail steps (ordered list) | none: locale text | none | web | LOCAL |
| Step 4 task 3: "I have added the forwarding address", then the box "Gmail's confirmation code just sent to me: {code}" | `GET /api/ingest/forwarding/pending` | `ForwardingPendingResponseSchema` (ADR 0073); all null until the mail arrives and after it expires | ingest | OK |
| Step 4 task 3: "I entered the code and saved the filter", ring green | `POST /api/onboarding/steps` `forwarding_confirmation`; status in `GET /api/onboarding/progress` | `CompleteOnboardingStepRequestSchema` | identity | OK (ADR 0074) |
| Step 4 task 4: "I made the test transfer, read the mail" (disabled with the note until tasks 2 and 3 are done) | `POST /api/ingest/bank-mail-settings/:accountId/test`, once per account, after the settings are saved | no body; `BankMailSettingResponseSchema`; 404 for an account that is not the user's or has no settings | ingest | OK (ADR 0079) |
| Step 4 task 4: waiting, read, failed with hint, per account | `GET /api/ingest/bank-mail-settings` | `BankMailSettingListResponseSchema` `testState`, `testHint` | ingest | OK (ADR 0079) |
| Step 4 task 4: result box "I read the test transaction", one row per account "{kind} · {bank}" / "•••• {last 4} · read the test mail, recognised the code "{memo}"", "Bank signature (DKIM)" / "Valid", "Saved to the system" / "These accounts are now in the Budget sheet" | `GET /api/ingest/bank-mail-settings` and `GET /api/budget/accounts` | kind, bank and last four digits from `PublicBankAccountSchema` (`accountNumberMasked`); `{memo}` from `testReadMemo` (ADR 0088: untrusted email text, plain text only, absent when the mail has no memo); DKIM result and read time from `dkimVerified` and `testReadAt` (ADR 0081) | budget, ingest | OK |
| Step 4: "Continue" shown only when the four tasks are done | `GET /api/onboarding/progress` | as the ring row above | identity | OK |
| Step 5: five commitment lines (never moves money; facts, log and appeal; your own rules in Settings; video stays on the device; trial records faults without penalties) | none: fixed locale text from the artboard, not the contract summary | none | web | LOCAL (B-07 closed by design, see the gaps table) |
| Step 5: "Press to confirm I have read and agree" / "I have read and agree" (`aria-pressed`); "Sign and start trial mode" shown only after it | browser state | none | web | LOCAL |
| Step 5: the cycle to sign | `GET /api/budget/overview` | `BudgetOverviewResponseSchema` `cycle.id` (the first cycle draft made after step 2); 404 `budget.cycle_not_found` is the error state | budget | OK; replaces `GET /api/budget/sample-cycle`, which has no schema and is no longer called |
| Step 5: "Sign and start trial mode" | `POST /api/contracts/sign` `{ cycleId }`, then `POST /api/onboarding/steps` `{ step: "sign_contract", skipped: false }`, then `POST /api/onboarding/finish`, then Home | `SignContractRequestSchema`, `SignContractResponseSchema`; `CompleteOnboardingStepResponseSchema`; `FinishSetupResponseSchema` (409 `identity.setup_incomplete` with `missing`) | rules, identity | OK for sign, steps and finish (ADR 0077). The trial starts at the first week start after signing (rules `computeTrialStart`, from `contract.signed`) |

Not called by any setup step any more: identity's step state read `GET /onboarding/steps/:step` (the old tour modal, no response schema), schedule's sample schedule read (the old review phase, not on the artboard: the canvas says there is no separate sample data step), and, from #667, `GET /api/budget/sample-cycle`.

Interim until #667: step 5 reads the first cycle draft from `GET /api/budget/sample-cycle` (no response schema) for the contract summary it signs. Until #667 the root layout also reads `GET /api/onboarding/progress` for an account still in setup, to let it through once `sign_contract` is done (`guardRedirect` `contractSigned`, PR #915). #667 removes both: the account leaves setup only through `POST /api/onboarding/finish`, and `guardRedirect` reads `user.state` only.

Route-contract test for #667: add `SignContractResponseSchema` to `POST /api/contracts/sign`, `FinishSetupResponseSchema` to `POST /api/onboarding/finish`, and schemas for the step 4 routes once B-04, B-05, B-06 and B-65 deliver them. `GET /api/budget/overview` already validates.

Demo seed for #667: no setup account starts at step 4 or 5 (gap B-70). The artboard sample values to seed are the forwarding address `u-7f3k9@in.mywife.example` and the confirmation code `482 913 771` (both made up). The artboard's account fields are empty with placeholders, so the seed holds no entered bank account for this account (the draft's three placeholder accounts exist and must not be shown as entered, MW-379); the e2e test types made-up values (test BIN `970400`, never the canvas account). The header and task 1 show the demo account's email instead of the artboard's `anh@gmail.com`, as on step 3.

Route-contract test (`services/gateway/test/route-contract.test.ts`): `GET /api/me`, `PUT /api/profile/locale`, `GET /api/settings`, `GET /api/onboarding/progress`, `POST /api/onboarding/steps` and `POST /api/onboarding/setup-answers` validate today. MW-267 extends the samples so the steps request carries `qa_templates` and the setup-answers request carries all ten keys.

`do_not_disturb`: owner decision Q-0014 point 9 (K) puts the Do Not Disturb explanation in step 3. Decided in L-7: Continue on step 3 records the optional `do_not_disturb` item, and the resume mapping moves it from step 5 to step 3.

Step 3 re-checked against `main` at `6f3dff4` for MW-268 (#666). The English texts of step 3 come from the canvas translation layer; only the Discord address text, the Do Not Disturb note and the alert lines are new. The reference screenshots show step 1 only: the gate captures step 3 from the runner with the `step` prop set to 3. The route-contract test covers every step 3 route with its schemas: both channel routes and the confirm routes, `PUT /api/settings` with `calendar.time_zone`, `POST /api/consents` (camera and both calendar consents), `GET /api/sync/calendar/status`, the two calendar link routes, the push routes and `POST /api/keys`.

## Home (`/`)

Artboard: `Dashboard`. Three columns at 1440 px (left: "Your day" card with the wheel, then "Next up" card; centre: the full-length character with halo, her speech bubble and the "Start focus session" button; right: "Budget cycle" card, then "To handle" card); one column at 820 and 390 px in the order left, centre, right. Home has its own character and bubble, not the shared companion panel. Rows re-checked against `main` at `5e53467` for MW-270 (#668), after #852 (B-09 home part), #855 (B-53) and #856 (B-10 home part). Owner answers Q-0021 apply: Q-I A, Q-J B, Q-K B, Q-L B (`docs/decisions.md`, 2026-12-16).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Today's date and "Now HH:MM" | browser clock in `calendar.time_zone` | `GET /api/settings` key `calendar.time_zone` (`GetSettingsResponseSchema`) | identity | LOCAL, OK |
| Wheel rows, one per block of today in order: time (`start`), title (`name`) | `GET /api/timetable-rows/day/:date` | `DayTimetableResponseSchema` `blocks[].start`, `name` | schedule | OK (B-41, B-08 and B-37 closed for Home) |
| Wheel row state chip: Done, Not done, In progress, Upcoming | same | `blocks[].occurrence.state` (`done`, `missed`, `in_progress`, `upcoming`) | schedule | OK; `finished_early`, `leave_requested`, `leave_granted` use the schedule screen chips (Q-AA) |
| Wheel row sub-line: "N minutes late" | same | `occurrence.minutesLate` (shown when not null and above 0 on a row not done; null for a current block with no recorded start) | schedule | OK |
| Wheel row sub-line: "09:00 – 10:30 · focus monitoring" | same | `start`, `end`, `monitored` | schedule | DERIVED |
| Wheel row sub-line: "60 minutes" (unmonitored task) | same | `occurrence.endsAt` minus `startsAt` | schedule | DERIVED |
| Wheel row sub-line: "Routine · on time", "Routine · reminder" | same | `type` `routine_block`, `occurrence.routine.checkinKind`, `minutesLate` 0 | schedule | DERIVED |
| Wheel row sub-line: "I'll remind you at 22:30" | same | `occurrence.routine.reminderAt` in the user's time zone | schedule | OK |
| Wheel centred on the row in progress (or the next upcoming) | same | first `in_progress`, else first `upcoming` | schedule | DERIVED |
| "N/M tasks" and the progress bar | same | count of `state` `done` (and `finished_early`) over all blocks | schedule | DERIVED |
| Tap a task row (`type` `task`, not done) to mark it done | `POST /api/tasks/complete` | `CompleteTaskRequestSchema` `taskId` = `occurrence.id`; `CompleteTaskResponseSchema` `task`; refusals `schedule.task_not_in_plan` (404), `schedule.task_invalid_state` (409), `schedule.task_subtasks_open` | schedule | OK (B-53 closed by #855, ADR 0059); after the save the web reloads the day route, it does not patch the row from `task` |
| Tap a done row to reopen it | none by decision (Q-J B) | none | none | not built: a done row is not a button |
| Routine rows (wake-up, lunch, bedtime) | none by decision (Q-L B) | none | none | read-only, not a button |
| Reaction after a tap: bubble text, hop, small expression sticker | locale keys; sticker from `GET /api/settings` keys `appearance.expression_set`, `appearance.expression_map` | `GetSettingsResponseSchema` | identity | OK (only after the server saved the change; no sad reaction, Q-J B) |
| Bubble text before any tap ("You are up, honey? …"); typing dots while it loads | `POST /api/ai/remarks` with `screen: "home"` and facts from this table | `RemarkRequestSchema`, `RemarkResponseSchema` | ai | OK (#788, demo text #822, Q-F) |
| Next up: block title, time range | `GET /api/timetable-rows/day/:date` | the `in_progress` block with `monitored` true, else the next `upcoming` one | schedule | DERIVED (Q-AA) |
| Next up: "with camera" | same plus browser | `monitored` and the device camera check, as on the schedule screen | schedule, web | DERIVED, LOCAL |
| Next up: the big count (55:00 at 09:35 for 09:00 to 10:30; the artboard draws 24:59) | same | `occurrence.endsAt` minus the clock, per second | schedule | DERIVED (Q-I A); parity accepts the real value |
| Next up: no monitored block left today | same | no `in_progress` or `upcoming` monitored block | schedule | DERIVED (Q-I A); sentence is `home.next.none`; the focus button is hidden (Q-AA) |
| "Start focus session" | navigation to `/schedule/focus?taskId=<occurrence.id>` (the focus screen starts the session) | none on Home | web | OK; hidden with no block left (Q-AA) |
| Budget cycle: "Week N/M" chip | `GET /api/budget/overview` | `BudgetOverviewResponseSchema` `weekIndex`, `cycle.weeks` | budget | OK |
| Budget cycle: cycle total ("10.000.000 ₫") | same | `cycleTotalVnd` | budget | OK (B-09 home part closed by #852, ADR 0057) |
| Budget cycle: bar = this week's spent over the week limit (Q-K B) | same | `weekSpentVnd` / `weekLimitVnd`, capped at 100 %; an empty bar when `weekLimitVnd` is 0 | budget | DERIVED (a display ratio of two server amounts; no money is computed) |
| Budget cycle: "Weekly limit 2.500.000 ₫" | same | `weekLimitVnd` | budget | OK |
| To handle: "N tasks" count | `GET /api/notify/action-items` | `ActionItemsResponseSchema` `items.length` | notify | DERIVED |
| To handle row: area chip (Budget, Schedule, Budget sheet, Settings) | same | `ActionItemSchema.link` by path prefix: `/budget/sheet` Budget sheet; `/budget`, `/anomalies`, `/penalties`, `/faults`, `/debts` Budget; `/schedule` Schedule; `/settings` Settings; `/routines` Routines; `/inbox` Messages | notify | DERIVED |
| To handle row: title | same | `ActionItemSchema.title` (`MessageRef` key and params) rendered from the web locale files; params ending in `Vnd` formatted as money (`40.000 ₫`), ending in `Date` as `DD/MM` | notify | OK (keys added by #856); the `en` texts of four keys differ from the canvas, see the note below |
| To handle row: call to action label | locale key per `ActionItemSchema.kind` | `ActionItemKindSchema` | web | DERIVED; labels for the six drawn kinds come from the canvas, the other six kinds share `home.todo.cta.open` (Q-AB) |
| To handle row: time ("Today 08:02", "Yesterday 21:10", "26/11") | same | `ActionItemSchema.openedAt` in `calendar.time_zone`: today "Today HH:MM", the day before "Yesterday HH:MM", older `DD/MM` | notify | OK (B-10 home part closed by #856, ADR 0058) |
| To handle row: urgent border (orange) or normal | same | `ActionItemSchema.urgent` | notify | OK (ADR 0058: urgent unless `setup_incomplete`) |
| To handle rows the canvas shows: unassigned expense, late task, penalty due, next cycle unsigned, Apple Calendar not connected, setup questions left | same | kinds `transaction_unassigned`, `task_late`, `penalty_due`, `commitment_unsigned`, `calendar_not_connected`, `setup_incomplete` | budget, schedule, rules, sync, identity | OK; producers exist for `task_late` (schedule) and `calendar_not_connected` (sync); the demo seed writes the other four (`apps/dev-runner/src/demo-action-items.ts`) |
| To handle row order | same | `GET /action-items` returns the order items were first reported; no order field | notify | DERIVED in the web: urgent first, then newest `openedAt` (Q-AB) |
| To handle row link | same | `ActionItemSchema.link` | notify | OK |
| "View schedule", "View budget", "View all" links | navigation to `/schedule`, `/budget`, `/todo` | none | web | OK |

Route-contract test (`services/gateway/test/route-contract.test.ts`): `GET /api/timetable-rows/day/:date`, `GET /api/budget/overview` (#852), `POST /api/tasks/complete` with its request and refusals (#855), `POST /api/ai/remarks` and `GET /api/settings` validate today. `GET /api/notify/action-items` validates a sample item with `openedAt` and `urgent` (#668).

Locale note (`en`): the four action titles carry the canvas wording since #668.

Demo seed for Home (gap B-36, Home part): the schedule part matches (#814, #846: six rows of 28 November, wake-up done on time, 08:30 to 08:50 missed 20 minutes late, deep work in progress at 09:35, bedtime reminder 22:30). The six action items match the artboard with `DEMO_NOW` on 28 November 09:35 (#856): unassigned 40.000 ₫ at today 08:02, late "Review the weekly plan" opened 08:50, 50.000 ₫ penalty due 30/11 opened 07:00, next cycle 14/12 to 10/01 unsigned opened yesterday 21:10, Apple Calendar not connected yesterday 20:00, setup questions 26/11 not urgent. Budget part (#668): the dev runner passes the demo clock to the budget service; the seeded cycle starts on Monday 16 November (week 2 of 4, 10.000.000 ₫, weekly limit 2.500.000 ₫) with 260.000 ₫ spent in the week of 23 to 29 November, the figure the `Budget` artboard shows for "This week". That bar reads 10 %; the `Dashboard` artboard draws 9 %, and parity accepts the real value.

Demo bubble (#668): the demo remark provider of `ai` answers the screen `home` with the canvas sentence, filled from the fact `nextStart` (the hour as a number for a start on the hour, else `HH:MM`); with no block left it shows the fallback sentence of the service.

## Schedule (`/schedule`)

Artboard: `Schedule`. Rows re-checked against `main` at `503341d` for MW-271 (#669), after B-41 (#802), B-42 (#804), B-43 (#805), B-44 (#809), B-45 (#810, #815), the schedule seed (#814), B-46 (#819) and B-47 (#818); values probed on the dev runner with a fresh demo state at `DEMO_NOW=2026-11-28T02:35:00Z`. Layout at 1440 px: main column (title "Schedule" with the four-tab switch on the right; then the two calendar chips and the buttons "Open timetable sheet" and "Connect calendars"; then the tab panel) and the shared companion on the right. At 820 and 390 px the companion moves below the main column; at 390 px the tab switch wraps under the title and every row puts its "Details" button under the text. Today panel: a seven-day strip (Mon to Sun, a state dot per day, today filled), then a day card (left, wide) and a side column (running-block card, details card, fault points card); at 390 px the side column follows the day card. Tabs are client-side on the canvas; the web keeps the chosen tab in `?tab=today|week|month|review` (default `today`).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Chip "Google Calendar · synced HH:MM" | `GET /api/sync/status` | `SyncStatusResponseSchema` `links[target=calendar]` `state`, `lastSyncedAt` | sync | OK (time shown in `calendar.time_zone`; demo reads 09:01 after #818) |
| Chip "Apple Calendar · not connected" (link to `/schedule/calendar`) | `GET /api/sync/calendar/status` | `CalendarStatusResponseSchema` `apple.connected`, `lastSyncedAt`, `lastResult` (and the same for `google`) | sync | OK (ADR 0050) |
| Buttons "Open timetable sheet", "Connect calendars" | navigation to `/schedule/timetable`, `/schedule/calendar` | none | web | OK (see L-3 for the target pages until #670 and #671 merge) |
| Day strip: weekday name and day number of the seven days of this week | `GET /api/settings` keys `calendar.week_start_day`, `calendar.time_zone`; browser clock | `GetSettingsResponseSchema` | identity | DERIVED |
| Day strip: state dot per day (all done green, something late gold, today, future none) | `GET /api/timetable-rows/days?from=&to=` | `DaysResponseSchema` `days[].outcome` (`all_done`, `something_late`, `in_progress`, `nothing_yet`) | schedule | OK (ADR 0047) |
| Day card heading: weekday, date, and the lunar date ("lunar 20th of the 10th month") | browser clock in `calendar.time_zone`; lunar from `apps/web/lib/lunar.ts` | none (pure calendar conversion, copy decided 2026-11-27, MW-097; shared package #434) | web | DERIVED |
| Day rows: time, title | `GET /api/timetable-rows/day/:date` | `DayTimetableResponseSchema` `blocks[]` `start`, `end`, `name`, `type`, `monitored` | schedule | OK (ADR 0046) |
| Day rows: state chip and row style (Done, Not done, In progress, Upcoming; after the actions: finished early, leave requested) | `GET /api/timetable-rows/day/:date` | `DayBlockSchema.occurrence.state` (`done`, `missed` = Not done, `in_progress`, `upcoming`, `finished_early`, `leave_granted`; `leave_requested` unused) | schedule | OK (ADR 0046) |
| Day rows: sub-line ("90 minutes · focus monitoring", "60 minutes") | `GET /api/timetable-rows/day/:date` | `start`, `end`, `monitored` | schedule | DERIVED |
| Day rows: sub-line "20 minutes late" | `GET /api/timetable-rows/day/:date` | `occurrence.minutesLate` | schedule | OK (ADR 0046) |
| Day rows: routine sub-lines ("Routine · on time", "Routine · reminder", "I will remind you at 22:30") | `GET /api/timetable-rows/day/:date` | `occurrence.routine.checkinKind`, `occurrence.routine.reminderAt` (shown in `calendar.time_zone`), `occurrence.state`, `minutesLate` | schedule | OK (ADR 0046) |
| "Details" on a row selects it (`aria-pressed`); the running block is selected by default | none | none | web | LOCAL |
| Running card: label "In progress", block title | `GET /api/timetable-rows/day/:date` | block with `occurrence.state` `in_progress` | schedule | DERIVED |
| Running card: big countdown | `GET /api/timetable-rows/day/:date` `occurrence.endsAt` and the clock | time left in the running block as recorded in `docs/decisions.md` for Q-0021 Q-I (reads 55:00 at the demo clock 09:35, the canvas draws 24:59) | schedule | DERIVED |
| Running card: camera note | none | none | web | LOCAL text; shown only when the block is monitored (Q-U) |
| Running card: "Open focus session" | navigation to `/schedule/focus?taskId=<occurrence.id>` (task blocks), then `GET /api/sessions/active?taskId=`; opened without a task, the focus screen reads the day view for the monitored block that is current | none | web, schedule | OK (`/schedule/focus` is the focus screen; `/monitor` redirects to it, keeping the task and the session) |
| Running card: "Finished early" | `POST /api/tasks/:id/finish-early` with `occurrence.id` | `FinishEarlyResponseSchema`; refusals `FINISH_EARLY_ERROR_CODES` | schedule | OK (ADR 0049) |
| Running card: "Ask for leave", reason field, "Send reason" (disabled while empty), "Cancel" | `POST /api/tasks/:id/leave` body `{ reason }` | `LeaveRequestSchema`, `LeaveResponseSchema`; refusals `LEAVE_ERROR_CODES`, `LeaveLimitDetailsSchema` `details.limit` | schedule | OK (ADR 0049); Q-T decided: leave only on a block not yet started |
| Closed state: "Finished early" or "Leave requested" label, confirmation sentence, "Undo" | none | Q-S decided: no Undo button; label and confirmation sentence only | web | LOCAL (after B-44) |
| Details card: "Details · <title>", Time, Repeats | `GET /api/timetable-rows/day/:date` | `start`, `end`, `repeatDays` | schedule | OK (ADR 0046) |
| Details card: Monitoring ("Camera, on device", "Without camera", "Not monitored", "Reminder only", "Wake-up photo", "Reminder at 22:30") | `GET /api/timetable-rows/day/:date`; `GET /api/settings` key `monitor.supervision_level` | task blocks: `monitored` (decision 2026-12-15: "Without camera" only when the device has no camera or supervision is not `full`); routine blocks: `occurrence.routine.checkinKind`, `reminderAt`; `GetSettingsResponseSchema` | schedule, identity | OK |
| Details card: Google Calendar "Synced", Apple Calendar "Not connected" | `GET /api/sync/calendar/status` | `CalendarStatusResponseSchema` `google.connected`, `apple.connected` | sync | OK (ADR 0050) |
| Details card: "Edit" | navigation to `/schedule/timetable` | none | web | OK |
| Details card: "Open in calendar" | link to `https://calendar.google.com` as drawn | none | web | LOCAL (Q-U: hidden when Google is not connected) |
| Fault points this week, "/ 10 points", "2 clean weeks in a row" | `GET /api/weeks/current` then `GET /api/weeks/:id/review` | `CurrentWeekResponseSchema` `week.id`; `WeeklyReviewResponseSchema` `faults.totalPoints`, `faults.scaleMax`, `faults.cleanWeekStreak` | schedule | OK (ADR 0048, ADR 0051) |
| Week tab: label "Week 23 – 29 November", legend | browser clock and `calendar.week_start_day` | none | web | DERIVED |
| Week tab: seven day columns, each with its blocks (time, title) and a state colour (done, late, in progress, upcoming) | `GET /api/timetable-rows/days?from=&to=` | `DaysResponseSchema` `days[].blocks[]` with `occurrence.state` | schedule | OK (ADR 0047) |
| Week tab: a day off | `GET /api/timetable-rows/days?from=&to=` | `days[].dayOff` | schedule | OK (no need for `/api/days-off`) |
| Week tab: "Edit the week in the timetable sheet" | navigation to `/schedule/timetable` | none | web | OK |
| Month tab: heading "November 2026 · lunar months 9 and 10", legend, 6 x 7 grid with the solar day, the lunar day ("1/10" on the first, "15 · full moon"), today | browser clock; `apps/web/lib/lunar.ts` | none | web | DERIVED (checked: 2026-11-28 is lunar 20/10, 2026-11-09 is 1/10, as drawn) |
| Month tab: dot per past day (all done, something late) | `GET /api/timetable-rows/days?from=&to=` (the 42 days of the grid; `schedule.days_range_max_days` default 42) | `days[].outcome` | schedule | OK (ADR 0047) |
| Review tab: "Tasks done 26 / 35", "Late 1", "Focus time 7 h 30", "Fault points 1 / 10" | `GET /api/weeks/:id/review` | `WeeklyReviewResponseSchema` `tasks.completed`, `tasks.planned`, `late.count`, `focus.minutes`, `faults.totalPoints`, `faults.scaleMax` | schedule | OK (ADR 0048) |
| Review tab: done per day bars ("5/5" ... with the day name) | `GET /api/weeks/:id/review` | `tasks.perDay[]` `day`, `planned`, `completed` | schedule | OK (ADR 0048) |
| Review tab: "Went well" and "Watch out" sentences | `GET /api/weeks/:id/review` | `notes.wentWell[]`, `notes.watchOut[]` `{ messageKey, params }`; text in the `vi` and `en` locale files (keys of ADR 0048) | schedule | OK (B-48, #820, #823): the demo returns the four canvas sentences (`well.wake_on_time`, `well.block_streak`, `watch.late_start`, `watch.late_today`); the web turns `messageKey` and `params` into text with the `schedule.review.*` keys of its locale files |
| Review tab: which week | `GET /api/weeks/current` then `/weeks/:id/review` | `CurrentWeekResponseSchema` `week.id`; open week returned with `open: true` | schedule | OK (ADR 0051) |
| Review tab: "Open the review in the timetable sheet" | navigation to `/schedule/timetable` | none | web | OK |
| Companion bubble ("You have 5 tasks today. After the deep work block we have lunch, honey.") | `POST /api/ai/remarks` with `screen: "schedule"` | `RemarkRequestSchema`, `RemarkResponseSchema` | ai | OK (B-49, #821, #822): the demo provider writes the canvas sentence; the web sends the facts `tasksToday` = `tasks.perDay[today].planned` (5) and `nextBlock` = title of the block after the running one |
| Loading, empty (no block today, day off), error per panel | the routes above | none | web | LOCAL (`ScreenState`, canvas components) |

Notes for MW-271:

- In `en`, block names are user data and are shown as entered; the week grid follows each block's repeat days, not the artboard's identical columns.
- The English canvas leaves Vietnamese words in place ("T2" ... "CN", "Xong"). 60-web acceptance 2 wins: `en` uses "Mon" ... "Sun" and "Done".
- Spec 60 section 6 says "the tab only shows the timetable": the day and week lists show timetable blocks (with routine blocks), not free checklist tasks.
- The current pages `/schedule/today`, `/schedule/review` and the month grid at `/schedule/calendar` belong to the old design (L-3).
- `apps/web/lib/weekly-review.ts` redeclares the review shape in zod; it must import `WeeklyReviewResponseSchema` from `packages/contracts` instead (ADR 0048).
- No open blockers: B-44 to B-49 and the schedule seed (#808) are closed.
- Parity runs need a fresh demo state: a stale `apps/dev-runner/.demo/demo-state.json` (written before #814) lacks `DEMO_SCHEDULE_SETTINGS`, so the wake row binds to breakfast and every past day reads `something_late`. Run with `DEMO_NOW=2026-11-28T02:35:00Z` and a new `DEMO_STATE_FILE` (or `pnpm demo:reset` first), and pin the browser clock to the same instant.
- Canvas self-contradictions (owner question Q-V): the week tab draws the same five blocks every day (Study English daily, deep work on Sunday) while the details card says deep work Mon to Sat and Study English Mon, Wed, Fri, and the today list has Study English on Saturday; the seed follows the details plus Saturday (`repeatDays` Mon, Wed, Fri, Sat). The details card shows start only for wake-up and bedtime but a range for lunch. The countdown 55:00 against the drawn 24:59 is Q-W.
- The seed gives Saturday 28 November the outcome `something_late` (ADR 0047, decisions 2026-12-16); the canvas draws today with the filled "today" style and its white dot, so the web shows today's style, never the outcome dot, for the current date in the strip and the month grid.

### Timetable sheet (`/schedule/timetable`)

Artboard: `Timetable` (MW-272, #670). Rows re-checked against `main` at `311b874` (2026-12-17), after #839 (ADR 0054), #840 (ADR 0055), #841 (ADR 0056), #846, #848 and #857 (ADR 0060). Layout at every width, top to bottom: back link "Schedule"; title "Timetable sheet"; help paragraph; problems box (`role="status"`, green "valid" line or the count and a list that scrolls inside the box, max 130 px); export card (title, note, one button, "Open spreadsheet" link after an export); two-tab switch "Blocks in a day" and "This week"; the tab panel. No companion on this artboard. Blocks tab: card with heading, help line, a table that scrolls inside its own area (max 420 px high, sideways inside the table only, min width 1120 px), header row Start, End, Block name, Type, Monitoring, Repeats on, then one row per block sorted by start (time picker, time picker, text, select, select, seven day toggles, "Edit"/"Lock", "Delete"), then "Add block" and the summary line. Week tab: card with "Week of 23 – 29 November", help line, seven day columns (scroll sideways inside the card, min width 980 px): day head (name and date, "N blocks" or "Day off"; today filled), the day-off button ("Past" disabled, "Set as day off", "Remove day off"), and the day's blocks in a list that scrolls inside the column (max 380 px): time range, name, monitoring label; monitored blocks on the soft background; a day off dims its blocks. The web keeps the tab in `?tab=blocks|week` (default `blocks`).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Rows: start, end, name, repeat days, locked, sorted by start | `GET /api/timetable-rows` | `TimetableRowsResponseSchema` `rows[]` `start`, `end`, `name`, `repeatDays`, `locked` | schedule | OK (ADR 0054) |
| Row type select (Work, Study, Routine, Rest) | `GET /api/timetable-rows`; saved with `PUT /api/timetable-rows/:id` | `TimetableRowSchema.displayType` (`TimetableDisplayTypeSchema`); `type` sent per Q-AJ (Routine and Rest `routine_block`, Work and Study `task`) | schedule | OK (ADR 0060) |
| Row monitoring select (Not monitored; Camera, on device or No camera) | `GET /api/timetable-rows`; `GET /api/settings` key `monitor.supervision_level`; device camera | `monitored`; `GetSettingsResponseSchema`. Two stored choices: the monitored choice reads "No camera" when the device has no camera or supervision is not `full` (decision 2026-12-15) | schedule, identity | OK |
| "Edit" opens a locked row | `POST /api/timetable-rows/:id/open` | `TimetableRowResponseSchema` `row` | schedule | OK |
| "Lock" saves and locks an open row | `PUT /api/timetable-rows/:id` | request `SaveTimetableRowRequestSchema`; response `SaveTimetableRowResponseSchema` (422 `RowInvalidErrorSchema`, 409 `schedule.row_locked`, 404 `schedule.row_not_found`) | schedule | OK |
| "Add block" adds an open draft row (defaults as drawn: empty times and name, Work, Not monitored, Mon to Fri); "Lock" on the draft creates it | `POST /api/timetable-rows` | `SaveTimetableRowRequestSchema`; `SaveTimetableRowResponseSchema` (201) | schedule | OK |
| "Delete" on an open row (a draft is discarded in the browser) | `DELETE /api/timetable-rows/:id` | `DeleteTimetableRowResponseSchema` `row`: null when gone at once, else the row with `pendingChange.removal` | schedule | OK (ADR 0056) |
| Pending change under a row: "From <date>: <start> – <end>, <monitoring>" or "Removed from <date>", "Cancel change" (Q-0023 part 2) | `GET /api/timetable-rows`; `POST /api/timetable-rows/:id/cancel-pending` | `TimetableRowSchema.pendingChange` (`PendingChangeSchema` `start`, `end`, `monitored`, `repeatDays`, `effectiveDate`, `removal`); `TimetableRowResponseSchema` | schedule | OK |
| Problems box: count and lines, each a link that focuses the field | 422 of `POST`/`PUT` above | `RowInvalidErrorSchema.details[]` (`TimetableRowProblemSchema`: `required` or `end_before_start` with `field`; `overlap` with `field: start`, `day`, `otherRowId`) | schedule | OK. Every save is checked by the server and a stored timetable is always valid; the box lists the problems of refused saves still open and shows the valid line when none is. Overlap problems with the same `otherRowId` make one line with their days; the other row's name comes from the row list (DERIVED) |
| Summary "6 blocks · 1 monitored block · 9 h 0 min monitored per week" | `GET /api/timetable-rows` | count of rows, count of `monitored`, sum of (`end` - `start`) x `repeatDays.length` of monitored rows | schedule | DERIVED |
| Week tab: heading "Week of 23 – 29 November", day names and dates, today, past | browser clock in `calendar.time_zone`; `calendar.week_start_day` from `GET /api/settings` | `GetSettingsResponseSchema` | identity | DERIVED |
| Week tab: blocks of each day (time range, name, monitoring label) and "N blocks" | `GET /api/timetable-rows` filtered by `repeatDays` (a day off still lists its blocks, dimmed, as drawn) | see rows | schedule | DERIVED |
| Week tab: day off per date | `GET /api/timetable-rows/days?from=&to=` | `DaysResponseSchema` `days[].dayOff` | schedule | OK |
| "Set as day off", "Remove day off" (days before today disabled as "Past") | `POST /api/days-off`, `DELETE /api/days-off/:date` | `DayOffRequestSchema`, `DayOffParamsSchema`, `DaysOffResponseSchema` `dates`; 422 `schedule.day_off_past`, 404 `schedule.day_off_not_found` | schedule | OK (ADR 0054) |
| Export card: note, "Export to Google Sheets", "Export again", "Exported at HH:MM" (in `calendar.time_zone`), "Open spreadsheet" link; disabled while problems remain | `POST /api/sync/export` body `{ kind: "timetable" }`; `GET /api/sync/export?kind=timetable` on load | `SheetExportRequestSchema`; `SheetExportResponseSchema` and `LastSheetExportResponseSchema` `export.url`, `export.exportedAt` | sync | OK (ADR 0055) |
| Export without a linked Google account: button disabled, note with a link to `/schedule/calendar`; failed export: one warning line (Q-0023 part 3) | `GET /api/sync/status`; 409 `not_linked`, 502 `source_unavailable`, `export_failed` of the export route | `SyncStatusResponseSchema` `links[target=sheets].state` | sync | OK |
| Back link "Schedule" | navigation to `/schedule` | none | web | OK |
| Loading, empty (no row yet), error | the routes above | none | web | LOCAL (`ScreenState`, canvas components) |

Notes for MW-272:

- Demo values (`DEMO_NOW=2026-11-28T02:35:00Z`, Saturday): the six canvas rows with canvas times. Study English is unmonitored on Mon, Wed, Fri, Sat (decision 2026-12-16), so the summary reads "6 blocks · 1 monitored block · 9 h 0 min monitored per week" and its row reads "Not monitored" with T7 on. No day off is seeded; Mon 23 to Fri 27 read "Past". The export card starts in the "never exported" state.
- The English canvas keeps "T2" ... "CN" and labels the routine type "Routines" (the nav word). As on the Schedule screen, `en` uses "Mon" ... "Sun" and "Routine". The canvas `en` word for "Không camera" is "No camera".
- Q-AJ (lead, 2026-12-17): "Routine" and "Rest" send `type: routine_block`, "Work" and "Study" send `type: task`; on an edit the stored `type` is kept unless the choice crosses between the two kinds.
- `/schedule/timetable` replaces the old `/schedule/sheet` (L-3): `/schedule/sheet` redirects to `/schedule/timetable`, and the old `sheet.*` keys, `TimetableSheetScreen`, `TimetableSheetView`, `lib/timetable-sheet.ts` and their test go away if nothing else uses them.
- Parity runs pin the browser clock to `DEMO_NOW` and use the fake camera (`apps/e2e/playwright.config.ts`), so the deep work row reads "Camera, on device".
- Left in place until its test may be removed: `TimetableSheetScreen`, `TimetableSheetView`, `lib/timetable-sheet.ts`, the `sheet.*` keys and the `/schedule/sheet` entry of the schedule area (`test/timetable-sheet.test.ts` asserts them; no page renders them).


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

Artboard: `Focus` (reference `Focus-{1440,820,390}-{vi,en}.png`). Own header instead of the top bar: back link "Schedule" (to `/schedule`), title "Focus session", state chip on the right. No companion panel. Three cards at 1440 px (left "Current block", centre timer, right "On-device camera"); one column at 820 and 390 px in the order left, centre, right. Rows re-checked against `main` at `aaede1d` for MW-274 (#672), after #737, #945, #1037 to #1041, #1054 and #1055. Demo (`DEMO_NOW=2026-11-28T02:35:00Z`): the deep work block is current with no session (Not started, 25:00); the optional `runningSession` seed adds one running pomodoro (1 / 3).

States drawn by the artboard (state chip, clock note, actions):

| State | Chip | Clock note | Actions | Camera chip and note |
| --- | --- | --- | --- | --- |
| Not started | "Not started" | "Each pomodoro is {n} minutes" | Start | "Not on", "The camera turns on when you press Start" |
| Focusing | "Focusing" | "Counted on the server clock" | Pause, Finished early (primary), Ask for leave | "Sees you", "Analysing on your device" |
| Paused | "Paused" (clock pulses) | same | Resume (primary), Ask for leave | "Paused", "Camera paused" |
| Break between pomodoros | "On a break between pomodoros" | same | Resume (primary), Ask for leave | same as paused |
| Ended | "Ended" | "Session ended" | Start a new session | "Paused" |
| Away (hard signal open) | "I can't see you at your desk" | unchanged | unchanged, plus the urgent prompt | "No person", "No face in the frame" |

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Block title "Deep work block", time "09:00 – 10:30" | `GET /api/timetable-rows/day/:date` (date in the user's zone) | `DayTimetableResponseSchema` `blocks[].name`, `start`, `end`, `occurrence.id` (the `taskId`) | schedule | OK |
| "monitored by the on-device camera"; a reduced level adds a note line and the camera reads "Not on" (Q-0029) | same, and `GET /api/settings` | `blocks[].monitored`; key `monitor.supervision_level` (`full` = camera) | schedule, identity | DERIVED |
| No monitored block now: the next block of today is shown, Start hidden (Q-0029) | `GET /api/timetable-rows/day/:date` | `blocks[]` with `monitored` and `occurrence.state` `upcoming` | schedule | DERIVED |
| Running session of the block (reload path, pause kept) | `GET /api/sessions/active?taskId=` | `ActiveSessionResponseSchema` `data.session` (`SessionViewSchema`); 404 `schedule.session_not_found` means no session | schedule | OK (ADR 0091) |
| Clock and ring: remaining time on the server clock; frozen and pulsing while paused | `GET /api/sessions/:id` | `GetSessionResponseSchema` `remainingSeconds`, `plannedEndAt`, `serverNow`, `phase`, `pause`, `durationMinutes` | schedule | OK (ADR 0086, ADR 0091) |
| Clock before start ("25:00") and "Each pomodoro is 25 minutes" | `GET /api/settings` | key `schedule.pomodoro_work_minutes` | identity | OK |
| "Pomodoro 1 / 3" and its bar while a session exists | `GET /api/sessions/:id` | `SessionViewSchema` `pomodoroIndex`, `pomodoroCount`, `remainingSeconds`, `durationMinutes` | schedule | OK (ADR 0092) |
| "Pomodoro 1 / 3" in the Not started state (no session yet) | `GET /api/timetable-rows/day/:date` | `DayBlockOccurrenceSchema` `pomodoroIndex`, `pomodoroCount` (ADR 0094; null with no plan task, then `1 / 1`) | schedule | OK |
| Start; Resume after a pomodoro break; "Start a new session" | `POST /api/sessions/start` body `{ taskId }`; `monitor` opens its session from `session.started` (ADR 0087), so the web does not call `POST /api/monitor/sessions/start` | `StartSessionRequestSchema` `taskId`, `StartSessionResponseSchema` (ADR 0094); 409 `START_SESSION_ERROR_CODES` show the generic action line; in the route-contract test | schedule | OK |
| Pause, Resume of a user pause (pause time does not count) | `POST /api/sessions/:id/pause`, `POST /api/sessions/:id/resume` | `PauseSessionResponseSchema`, `ResumeSessionResponseSchema` `data.session`; 409 `PAUSE_SESSION_ERROR_CODES`, `RESUME_SESSION_ERROR_CODES` | schedule | OK (ADR 0086); a refusal shows one alert line under the actions (Q-0029) |
| Break between pomodoros ("On a break between pomodoros") | `GET /api/sessions/:id` | `phase: "break"`, `break.endsAt`, `break.remainingSeconds` | schedule | OK |
| Finished early | `POST /api/tasks/:id/finish-early` (`occurrence.id`) | `FinishEarlyResponseSchema` `task`, `session`; 409 `FINISH_EARLY_ERROR_CODES`; monitoring ends from `session.ended` (ADR 0087) | schedule | OK (ADR 0049) |
| "Ask for leave" while running, paused or on a break: reason field, "Send reason and stop the session" (looks enabled as on the canvas and does nothing while empty), Cancel. Q-0029 A: stops the session and keeps the reason; not a leave | `POST /api/sessions/:id/stop` takes an optional `reason` kind and schedule stores it (ADR 0094); `POST /api/tasks/:id/leave` refuses a started block | `StopSessionRequestSchema` `reason` (ADR 0094); the screen sends `other` (the contract keeps a reason kind, never text, so the typed words stay on the screen) | schedule | OK |
| Distractions count | `GET /api/monitor/sessions/:id/summary` | `SessionSummaryResponseSchema` `distractionCount` | monitor | OK (ADR 0093); in the route-contract test |
| Fault points this session | same | `faultPoints` (read from rules by `sessionId`); 503 `monitor.summary_unavailable` shows the error line, never a number | monitor, rules | OK (ADR 0093) |
| Session log: time and line, newest first; empty line "No events yet. Press Start to begin the session." (`--:--:--`) | same | `log[]` `at`, `kind`, `messageKey` (`monitor.log.*`), `params`, `faultPoints`; the empty line is locale text; the web has a text for every `monitor.log.*` key in both languages | monitor | OK |
| Log lines of a finished pomodoro, the completed block, finish early, stop and silence: "Pomodoro n/3 done, 5 minutes break", "All 3 pomodoros done, block complete", "You finished early", "You stopped: <reason>", "No answer in 60 seconds: 2 fault points (silence)", and the points of a reason line ("1 fault point") | same | `SessionLogKindSchema` `pomodoro_finished`, `all_pomodoros_finished`, `finished_early`, `stopped_with_reason`, `silence`; `log[].faultPoints` on reason and silence entries (ADR 0095) | monitor, schedule, rules | OK |
| Heartbeat with filtered events, never a frame; nudges of soft signals | `POST /api/monitor/heartbeat` | `HeartbeatRequestSchema` (strict, `FocusEventSchema`); `HeartbeatResponseSchema` `nudges[]` `signal`, `messageKey` | monitor | OK (ADR 0091) |
| Hard signal (`no_face`, `camera_off`, `tab_away`) opens the urgent prompt | heartbeat events open a ticket (#737); `GET /api/monitor/tickets/open` | `OpenReasonTicketResponseSchema` `ticket.id`, `answerBy`, `signal` | monitor | OK (ADR 0083) |
| Urgent prompt heading by signal ("I can't see you at your desk" for `no_face`; one locale key per `TicketSignalSchema` value) | same | `ticket.signal` | monitor | OK |
| Urgent prompt: seconds left | same | `answerBy` minus server time (offset from `SessionViewSchema.serverNow`) | monitor | DERIVED |
| Urgent prompt: four chips (restroom, urgent phone call, water, other) and send | `POST /api/monitor/reasons` | `GiveReasonRequestSchema` `kind`: `restroom`, `interruption`, `water`, `other` with no `text` (Q-0029); `GiveReasonResponseSchema` `state`, `scoredAs`, `messageKey` | monitor | OK |
| Camera frame, camera chip and note | browser (MediaPipe on the device, CPU delegate without WebGL, #945) | none | web | LOCAL |
| Signals: "Present", "Work tab open", "Connection to the server" ("Stable" from the last heartbeat), "Looking away, yawning" "Noted only, never a fault" | browser analysis, `visibilitychange`, heartbeat result; locale text | none | web | LOCAL |
| Toggles: "Always-on-top small window" (on), "Sound when time is up" (on), "Full screen" (off) | browser (Document Picture-in-Picture, audio, Fullscreen API); local storage (Q-0029) | none | web | LOCAL |
| "Prototype: simulate leaving the desk", "Prototype: jump to the last 5 seconds" | none | none | none | not built (Q-0029) |
| "View Faults and penalties" | navigation to `/budget?tab=penalties` | none | web | OK |
| "Schedule" back link | navigation to `/schedule` | none | web | OK |
| Loading (grey skeleton rows in the three cards), error (one `role="alert"` line with "Try again" in the centre card) | the routes above | none | web | LOCAL (Q-0029) |

## Budget (`/budget`)

Artboards: `Budget`, `BudgetPenalties` (tabs overview, transactions, unusual transactions, faults and penalties, debts, history).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Overview tab | see "Overview tab (MW-275, #673)" below | | | |
| Transactions tab | see "Transactions tab (MW-276, #674)" below | | | |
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
| Due penalty: where to pay (account name and code) and the transfer-it-yourself instruction | `GET /api/budget/overview` | `bankAccounts[]` with `kind` `penalty_savings`: `name`, `code`; the memo code is `PenaltyLedgerEntrySchema` `transferCode` | budget, rules | OK (spec 12: the receipt must arrive in that account) |
| Over-limit list: week, category, excess, deduction | `GET /api/budget/over-limit` | local `OverLimitItem` | budget | C |
| Rules in force: tiers, cap, signed date | `GET /api/contracts/status` | `CommitmentContractSchema.summary`; response wrapper local | rules | C |
| Reward: clean days N of M, unlocked date and amount | none (the current web calls `/api/rewards`, which does not exist) | none | rules | R (gap B-23) |
| Debts tab | see "Debts tab (MW-279, #677)" below | | | |
| History tab | see "History tab (MW-280, #678)" below | | | |
| "Open budget sheet", "Edit in the budget sheet" | navigation | none | web | OK |

### Overview tab (MW-275, #673)

Artboard: `Budget` with the tab "Overview" (reference `Budget-<width>-<locale>.png`). Regions in order: heading "Budget" with "Open budget sheet"; the six-tab track; three tiles in one row at 1440 and 820 px (cycle hero tile, "This week", "Penalties"), stacked at 390 px; two cards side by side at 1440 px, stacked at 820 and 390 px ("Spending categories · this cycle" with "Edit in the budget sheet", a bounded category list and the read-only note; "Today's transactions" with "View all transactions", a bounded list and the "Spent … today" line); the shared companion panel beside `main` at 1440 px and below it at 820 and 390 px. Rows re-checked against `main` at `4fec2f9` (2026-12-17), after #859 (refund netting of the category rows), #864 (B-55), #865 (B-09 budget part, B-20 unknown expense, ADR 0061), #868 (B-54, ADR 0062), #869 (B-36 budget part), #871, #872 and #875. No open backend gap blocks this tab.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Cycle label "Cycle 16/11 – 13/12 · week 2/4" | `GET /api/budget/overview` | `BudgetOverviewResponseSchema` `cycle.firstDay`, `cycle.weeks`, `weekIndex`; last day = `firstDay` + 7 × `weeks` − 1 | budget | OK, DERIVED (date arithmetic only) |
| Cycle total "10.000.000 ₫" | same | `cycleTotalVnd` | budget | OK (#852) |
| "Spent 920.000 ₫ · 9.080.000 ₫ left in the cycle" | same | `cycleSpentVnd`, `cycleRemainingVnd` (open unknown spend included, ADR 0061; `cycleRemainingVnd` may be negative) | budget | OK (#865) |
| "This week" 260.000 / 2.500.000 ₫ | same | `weekSpentVnd`, `weekLimitVnd` | budget | OK (#852; open unknown spend included since #865) |
| "This week" bar | same | `weekSpentVnd` / `weekLimitVnd`, capped at 100 %, empty bar when the limit is 0 | budget | DERIVED (as Home, Q-K B) |
| "Penalties" 50.000 ₫, chip "Awaiting payment · due 30/11" | `GET /api/penalties` | `ListPenaltiesResponseSchema` `penalties[].amountVnd`, `status` (`due`), `dueDate` (a UTC instant, shown as a date in `calendar.time_zone`) | rules | OK (Q-AD decided: earliest `due` entry; none gives 0 ₫ and no chip) |
| Category rows in service order: name, priority tag (Need, Want), "Code AU" chip | `GET /api/budget/overview` | `categories[].category.name`, `priority` (keys `budget.priority.*`), `shortCode` | budget | OK |
| Category bar colour (accent for need, gold for want) | same | `category.priority` | budget | DERIVED |
| Category "270.000 / 3.200.000 ₫" and "Left: 2.930.000 ₫ in the cycle" | same | `categories[].cycleSpentVnd`, `categories[].category.cycleLimitVnd`, `categories[].cycleRemainingVnd` (net of refunds, #859; never `spentVnd` or `remainingVnd`, which are the current week) | budget | OK (#865) |
| Category bar | same | `cycleSpentVnd` / `category.cycleLimitVnd`, capped at 100 %, empty when the limit is 0 | budget | DERIVED |
| Today's transactions: booked rows of today, newest first | same | `transactions[]` of the current cycle (`cycleId`) with `direction` `out`, `occurredAt` on today's date in `calendar.time_zone`, and counted as spending: `categoryId` set, or `transactionType` `foreign_card` with none (so internal transfers are not listed or counted) | budget | DERIVED |
| Booked row title "Lunch · transfer with code AU" | same | `memo`, then `budget.overview.tx.withCode` with the category `shortCode` when `transactionType` is `coded_unplanned` or `planned_transfer` | budget | DERIVED (L-4, decided); seed memo "Cơm trưa" / "Lunch", `transactionType` `planned_transfer` (#869) |
| Booked row sub-line "Today 12:14 · Food · matched to receipt" | same, plus `GET /api/settings` `calendar.time_zone` | `occurredAt`, category `name` by `categoryId`, `reconciliationResult` (new sub-line keys `budget.overview.tx.reconciliation.*`) | budget, identity | DERIVED |
| Booked row amount "−60.000 ₫" | same | `amountVnd`, `direction` | budget | OK |
| Unknown expense row (chibi with the question pose, "Unknown expense, no code", "Today 08:02 · which category is it?", "−40.000 ₫") placed by time among the booked rows | same | `anomalies[]` with `expense` present: `expense.amountVnd`, `expense.occurredAt` (today in `calendar.time_zone`); title and sub-line are locale keys; `expense.memo` is untrusted text (empty in the seed) | budget | OK (#865) |
| "Choose a category" opens one button per offered category | same | `expense.offeredCategoryIds`, names from `categories[]`; empty list (earlier cycle, cycle not running, already booked, #872) means no button and no picker | budget | OK (#865; Q-AG decided: the service list; the seed makes all five categories `variable`, so the demo offers the five the canvas draws) |
| Pick a category for the unknown expense | `POST /api/budget/anomalies/:id/category` (`:id` = `anomalies[].id`) | `AnswerUnknownExpenseRequestSchema` `{ categoryId }`, `AnswerUnknownExpenseResponseSchema` `{ anomalyId, categoryId, transactionId }`; refusals 400 `budget.category_not_offered`, 404 `budget.anomaly_not_found`, 409 `budget.anomaly_already_answered`, 409 `budget.cycle_not_running` (ADR 0062) | budget | OK (#868) |
| After the pick: "Assigned to Food", "Today 08:02 · next time please add the code AU" | the answer route, then a reload of `GET /api/budget/overview` (and of the remark, its cache key holds the facts since #871) | the anomaly leaves `anomalies[]`; the booked row in `transactions[]` has `transactionType` `unknown`, `categoryId` set: title from the category `name`, hint from its `shortCode` | budget | OK (#868), DERIVED |
| "Spent 105.000 ₫ today in 3 transactions." | same | `todaySpentVnd` (open unknown spend included); the count is the number of rows of the today list (booked plus unknown) | budget | OK (#865), count DERIVED |
| "Open budget sheet", "Edit in the budget sheet" | navigation to `/budget/sheet` | none | web | OK |
| "View all transactions" | navigation to the transactions tab (`/budget?tab=transactions`) | none | web | OK |
| Figures that link to the budget sheet (60-web acceptance 5) | navigation: cycle tile, week tile, each category row to `/budget/sheet`; penalty tile to the faults and penalties tab `/budget?tab=penalties` (tab keys `overview`, `transactions`, `unusual`, `penalties`, `debts`, `history`, default `overview`) | none | web | OK (Q-AC decided) |
| Companion bubble "You have only used 10% of this week's limit, well done. There is one 40.000 ₫ expense I do not know where to put." | `POST /api/ai/remarks` with `screen: "budget"`, facts `weekPercent` (integer, floor of `weekSpentVnd` × 100 / `weekLimitVnd`), `unknownCount` (open anomalies with `expense`), `unknownVnd` (sum of their `expense.amountVnd`), all non-negative integers | `RemarkRequestSchema`, `RemarkResponseSchema` | ai | OK (#864; 100 % or more, or a limit of 0, gives the fallback sentence) |
| Loading, empty (no cycle: 404 `budget.cycle_not_found`), error with retry | same routes | `ScreenState` with `stateKeys("budget.overview")` | web | OK (Q-AE decided, see the proposal under Questions) |

Route-contract test (`services/gateway/test/route-contract.test.ts`): `GET /api/budget/overview` (the sample carries one category row, one transaction and one unknown expense), `GET /api/penalties`, `POST /api/ai/remarks` (with the budget facts as the request), `GET /api/settings` and `POST /api/budget/anomalies/:id/category` validate, so every value of the table is covered.

Demo seed for the overview (B-36 budget part) must hold, with `DEMO_NOW` 28/11 09:35: five categories in this order, names per locale like the demo dishes, Ăn uống / Food AU need 3.200.000, Đi lại / Transport DL need 1.200.000, Nhà cửa, hoá đơn / Housing and bills NH need 2.400.000, Ăn ngoài, cà phê / Eating out and coffee AN want 1.600.000, Giải trí / Entertainment GT want 1.600.000 (total 10.000.000); booked spending 18/11 electricity 450.000 NH, 20/11 market 210.000 AU, 24/11 petrol 35.000 DL, 26/11 coffee 120.000 AN, 28/11 07:40 parking 5.000 DL, 28/11 12:14 lunch 60.000 AU (Q-AF), all matched to a receipt; one open unknown expense 28/11 08:02 of 40.000 ₫; in rules one penalty of 50.000 ₫ with status `due` and due date 30/11. The sample bank accounts stay made up. Delivered by #869 (`services/budget/src/demo-seed.ts`, `apps/dev-runner/src/demo-penalty.ts`): the five categories, all `variable`, the six booked rows matched to a receipt (the 20/11 memo is "Đi chợ" / "Groceries"), the unknown expense opened through the real unknown-spend handler with an empty memo, and the penalty due 30/11 23:59:59 local. Expected values with the seed: cycle spent 920.000, left 9.080.000; week 260.000 of 2.500.000 (10 %); today 105.000 in 3 rows; Food 270.000 / 3.200.000, left 2.930.000. A persistent `.demo/demo-state.json` from before #869 keeps the old categories: run `pnpm demo:reset` before a parity run.

### Transactions tab (MW-276, #674)

Artboard: `Budget` with the tab "Transactions" (`startTab` `tx`; no reference screenshot is stored for this tab, so the gate compares with the runner at the three widths). Regions in order: heading "Budget" with "Open budget sheet" and the six-tab track (shared with the overview, unchanged); one card holding a header row (title "All transactions" on the left, a three-button range group "Day", "Week", "Cycle" with `aria-pressed` on the right, wrapping under the title when narrow); one summary line; one bounded list (max height 320 px, own scroll bar, `tabindex="0"`, label "Transaction list, scroll to see more") of day groups, newest day first, each with a bold day label and its rows newest first; a row is title over sub-line on the left, a status chip, the signed amount on the right (out in text colour with "−", in in the ok colour with "+"); the shared companion panel as on the overview. Default range "Day"; "View all transactions" on the overview opens this tab with "Day". Mapped against `main` at `a281772` (2026-12-17).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Tab URL and range | navigation `/budget?tab=transactions&range=day` (`range` keys `day`, `week`, `cycle`, default `day`; a missing or unknown `range` is `day`) | none | web | OK (lead decision proposed, as Q-AC tab keys) |
| Rows of the range "Day" | `GET /api/budget/overview` | `transactions[]` with `cycleId` = `cycle.id` and `occurredAt` on today's date in `calendar.time_zone` (`GET /api/settings`), plus `anomalies[]` with `expense` on that date | budget, identity | DERIVED (selection only) |
| Rows of the range "Week" | same | `transactions[]` with `cycleId` = `cycle.id` and `weekIndex` = `weekIndex`, plus `anomalies[]` with `expense.occurredAt` in that week | budget | DERIVED |
| Rows of the range "Cycle" | same | `transactions[]` with `cycleId` = `cycle.id`, plus every `anomalies[]` with `expense` | budget | DERIVED |
| Cycle funding row "+10.000.000 ₫", "You funded the spending account · code MW-F-C4-CT", "07:05 · Cycle funding, transferred by you" (16/11) | same | `transactions[]` with `direction` `in`, `transactionType` `cycle_funding`, `occurredAt`, `bankAccountId`, `fundingCode`, `reconciliationResult` `matched` (ADR 0063); `memo` is the email's text | budget | OK (#883) |
| Summary "Today: spent 105.000 ₫ · 3 transactions", "Week 23 – 29/11: spent 260.000 ₫ · 5 transactions", "Cycle 16/11 – 13/12: spent 920.000 ₫ · money in 10.000.000 ₫ · 8 transactions" | same | spent: `todaySpentVnd`, `weekSpentVnd`, `cycleSpentVnd` (net of refunds, open unknown spend included); range dates from `cycle.firstDay`, `weekIndex`, `cycle.weeks`; count = rows shown | budget | OK; dates and count DERIVED |
| Summary "money in 10.000.000 ₫" (shown only when not 0) | same | `todayInVnd`, `weekInVnd`, `cycleInVnd` (ADR 0063) | budget | OK (#883) |
| Day group label "Saturday 28/11 · today", "Thursday 26/11" | same, plus `GET /api/settings` | `occurredAt` (or `expense.occurredAt`) as a local date in `calendar.time_zone`; weekday from `schedule.weekday_long.*` | budget, identity | DERIVED |
| Booked row title "Lunch · code AU" | same | `memo` (untrusted text, shown as text), then the category `shortCode` by `categoryId` when it is set | budget | DERIVED (new key, see Q-AH) |
| Booked row sub-line "12:14 · Food" | same | local time of `occurredAt`, category `name` by `categoryId` | budget | DERIVED |
| Chip "Matched to receipt" | same | `reconciliationResult` `matched` | budget | OK (other results: Q-AH) |
| Amount "−60.000 ₫", "+10.000.000 ₫" | same | `amountVnd`, `direction` | budget | OK |
| Open unknown expense row "Unknown expense, no code", "08:02 · No category yet", chip "Waiting for you to assign", "−40.000 ₫" | same | `anomalies[]` with `expense`: `expense.occurredAt`, `expense.amountVnd`; title, sub-line and chip are locale keys | budget | OK (#865) |
| The same expense after it is assigned on the overview: "Expense without code · assigned", "08:02 · Food", "Matched to receipt" | same | the booked row in `transactions[]` with `transactionType` `unknown` and `categoryId` set; category `name` | budget | OK (#868), DERIVED; with `categoryId` and `receiptId` both set the chip is the matched one, else it follows `reconciliationResult` (Q-AH) |
| "Day", "Week", "Cycle" | none (filters the rows above, no new request) | none | web | OK |
| Loading, empty (no cycle: 404 `budget.cycle_not_found`), error with retry | same route | `ScreenState` with the overview's state keys | web | OK (as Q-AE) |
| Empty range (no row in the range) | same | none | web | Q-AH |

Route-contract test (`services/gateway/test/route-contract.test.ts`): the tab calls only `GET /api/budget/overview` and `GET /api/settings`, both validated; the overview sample carries one `cycle_funding` transaction and the money-in totals (#883).

Demo seed for the tab (B-36 transactions part, delivered by #883), with `DEMO_NOW` 28/11 09:35: booked times 18/11 09:10 electricity, 20/11 17:45 groceries, 24/11 18:20 petrol, 26/11 15:02 coffee; memos `vi` "Tiền điện", "Đi chợ", "Đổ xăng", "Cà phê với bạn" and `en` "Electricity bill", "Groceries", "Fuel", "Coffee with a friend"; cycle sequence 4 and one cycle funding receipt of 10.000.000 ₫ on 16/11 07:05 into the spending account (code `CT`, made-up number) with code `MW-F-C04-CT`. Expected values: Day 3 rows, spent 105.000; Week 5 rows, spent 260.000; Cycle 8 rows, spent 920.000, money in 10.000.000.

### Debts tab (MW-279, #677)

Artboard: `Budget` with the tab "Debts" (`startTab` `debt`; no reference screenshot is stored for this tab, so the gate compares with the runner at the three widths). Regions in order: heading "Budget" with "Open budget sheet" and the six-tab track (shared, unchanged); one card holding a header row (title "Debts with friends" on the left, an outline button "Add debt" on the right with `aria-expanded`, reading "Close" while the form is open); when open, a soft form box with a two-chip group "Debt type" ("Lent to a friend" pressed by default, "Borrowed from a friend", `aria-pressed`), three fields in an auto-fit grid ("Person" text with placeholder "Friend's name", "Amount (₫)" numeric with placeholder "Example: 300000", "Due date (optional)" date picker) and "Save debt" (primary when a person and an amount above 0 are entered, dashed and disabled otherwise); one bounded list (max height 320 px, own scroll bar, `tabindex="0"`, label "Debt list, scroll to see more"); a row is a kind chip ("Receivable" in the ok colours, "Payable" in the late colours), title over sub-line, a state chip (soft), the amount left on the right (min width 110 px) and, while the debt is open, one outline button ("Write off" for a receivable, "Mark as paid" for a payable); under the list one muted help line ("When a friend pays, I match the receipt by name and remaining amount and reduce the debt. Anything that does not match goes to Unusual transactions."); the shared companion panel as on the overview (same bubble on every Budget tab). Mapped against `main` at `f303399` (2026-12-18). No open backend gap blocks this tab.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Tab URL | navigation `/budget?tab=debts` | none | web | OK (Q-AC tab keys) |
| Rows, in service order (the seed gives Minh, then Lan as drawn) | `GET /api/budget/debts` | `DebtListResponseSchema` `debts[]`, every state (a closed debt stays listed with its closed state, as the artboard does after a close) | budget | OK, DERIVED (L-9) |
| Kind chip "Receivable", "Payable" | same | `debts[].kind` | budget | OK |
| Title "Minh borrowed from you 500.000 ₫", "You borrowed from Lan 200.000 ₫" | same | `kind`, `person` (untrusted text, shown as text), `amountVnd` | budget | OK |
| Sub-line "Paid back 200.000 ₫ · due 05/12", "due 30/11", "no due date" | same, plus `GET /api/settings` | `settledVnd` (part shown only when above 0), `dueAt` as a local date `dd/MM` in `calendar.time_zone`; `null` gives "no due date" | budget, identity | OK, DERIVED |
| State chip "Open", "Partly paid", "Settled", "Written off" | same | `state` (`open`, `partially_settled`, `settled`, `written_off`) | budget | OK |
| Amount left "Left: 300.000 ₫"; "0 ₫" when closed | same | `amountVnd` − `settledVnd` (open, `partially_settled`); `0 ₫` for `settled`, `written_off` | budget | DERIVED (display subtraction only, as `apps/web/lib/debts.ts` `remainingVnd`) |
| "Write off" (receivable, open or partly paid) | `POST /api/budget/debts/:id/write-off`, then a reload of `GET /api/budget/debts` | `DebtResponseSchema`; refusals 404 `budget.debt_not_found`, 409 `budget.debt_closed`, `budget.debt_wrong_kind`, `budget.debt_no_category`, `budget.cycle_not_running` (ADR 0072) | budget | OK |
| "Mark as paid" (payable, open or partly paid) | `POST /api/budget/debts/:id/paid`, then the reload | `DebtResponseSchema`; refusals as above | budget | OK |
| "Add debt" / "Close", the kind chips | none (opens and closes the form) | none | web | LOCAL |
| "Save debt" | `POST /api/budget/debts`, then the reload | `CreateDebtRequestSchema` `{ kind, person (trimmed), amountVnd (digits only, > 0), dueAt, fundingCategoryId: null }`, `DebtResponseSchema` (201); refusals 400 `budget.invalid_debt`, 404 `budget.cycle_not_found` | budget | OK (L-9 for `dueAt` and `fundingCategoryId`) |
| Help line under the list | locale text | none | web | OK |
| Companion bubble | as the overview (`POST /api/ai/remarks`, `screen: "budget"`, the overview facts) | `RemarkRequestSchema`, `RemarkResponseSchema` | ai | OK (the artboard passes the same sentence on every tab) |
| Loading, error with retry | `GET /api/budget/debts` | `ScreenState` with new keys `stateKeys("budget.debts")` | web | OK (as Q-AE) |
| Empty (no debt at all) and a refused save or close | none | none | web | L-9 |

Route-contract test (`services/gateway/test/route-contract.test.ts`): `GET /api/budget/debts`, `POST /api/budget/debts`, `POST /api/budget/debts/:id/write-off` and `POST /api/budget/debts/:id/paid` validate since #940; with `GET /api/settings` and `POST /api/ai/remarks` (already covered) every route of the tab is in the test. The builder keeps them and adds nothing.

Demo seed for the tab (B-36 debts part, delivered by #940, `services/budget/src/demo-seed.ts` `DEMO_DEBTS`): receivable Minh 500.000 ₫, 200.000 ₫ paid back, `partially_settled`, due 05/12 12:00 local; payable Lan 200.000 ₫, nothing paid, `open`, due 30/11 12:00 local; no funding category. Expected rows: "Receivable · Minh borrowed from you 500.000 ₫ · Paid back 200.000 ₫ · due 05/12 · Partly paid · Left: 300.000 ₫ · Write off" and "Payable · You borrowed from Lan 200.000 ₫ · due 30/11 · Open · Left: 200.000 ₫ · Mark as paid". "Write off" on Minh books 300.000 ₫ to a `want` category of the seed (no contingency fund is seeded; ADR 0072), so it changes the overview: run `pnpm demo:reset` after clicking it.

### History tab (MW-280, #678)

Artboard: `Budget` with the tab "History" (`startTab` `hist`; no reference screenshot is stored for this tab, so the gate compares with the runner at the three widths). Regions in order: heading "Budget" with "Open budget sheet" and the six-tab track (shared, unchanged); one card holding a header row (title "Budget history" on the left; on the right a two-button group "By cycle", "By week" with `aria-pressed` and the group label "View by", then a primary button "Export all to Google Sheets" that reads "All exported" once every listed period is exported; the row wraps when narrow); one muted help line ("Each closed cycle or week keeps its figures as they were at closing. Export to Google Sheets creates a spreadsheet in your Google Drive with three tabs: summary, categories and transactions. It uses the Google permission already granted for sync."); one bounded list (max height 420 px, own scroll bar, `tabindex="0"`, label "Past periods, scroll to see more"); a row is title over sub-line, four labelled figures ("Budget", "Spent", "Left over" in the ok colour, "Penalties"), an outline button "View details" / "Hide details" with `aria-expanded`, and either an outline button "Export to Google Sheets" or, once exported, the soft ok link "Exported · open spreadsheet"; an opened row shows one tile per category (name, "spent / limit ₫", a bar in the accent colour for need and gold for want) in an auto-fit grid (min 220 px); the shared companion panel as on the overview (same bubble on every Budget tab). Default mode "By cycle". Mapped against `main` at `4376567` (2026-12-18). No open backend gap blocks this tab (#1163 and #1164 merged as #1167 and #1166).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Tab URL and mode | navigation `/budget?tab=history&mode=cycle` (`mode` keys `cycle`, `week`, default `cycle`; a missing or unknown `mode` is `cycle`) | none | web | OK (L-10) |
| Rows "By cycle", newest first, closed cycles only | `GET /api/budget/history/cycles?page=&pageSize=` (`pageSize` up to 100, L-10) | `BudgetHistoryCyclesResponseSchema` `items[]` (`CycleSummarySchema`), `page`, `pageSize`, `total` | budget | OK (#1167, ADR 0098) |
| Cycle title "Cycle 3 · 19/10 – 15/11" | same | `sequence`, `firstDay`, `lastDay` | budget | OK, DERIVED (date format) |
| Cycle sub-line "Closed 15/11 · 2 clean weeks", "Closed 20/09 · trial mode" | same | `lastDay`, `cleanWeeks`; `trial` true replaces the clean-week count with "trial mode" | budget, rules | OK, DERIVED |
| Rows "By week", newest first, closed weeks only | `GET /api/budget/history/weeks?page=&pageSize=` | `BudgetHistoryWeeksResponseSchema` `items[]` (`WeekSummarySchema`), `page`, `pageSize`, `total` | budget | OK (#1167, ADR 0098) |
| Week title "Week 1 of this cycle · 16 – 22/11", "Week 4 of cycle 3 · 09 – 15/11" | same, plus `GET /api/budget/overview` `cycle.id` for "this cycle" | `weekIndex`, `firstDay` (+ 6 days), `cycleId` equal to the overview `cycle.id` gives "this cycle", otherwise `cycleSequence` | budget | OK, DERIVED |
| Week sub-line "Closed · clean week", "Closed · 4 fault points" | same | `faultPoints` (0 gives "clean week") | budget, rules | OK, DERIVED |
| "Budget" 10.000.000 ₫ / 2.500.000 ₫ | same | `plannedVnd` | budget | OK |
| "Spent" 9.240.000 ₫ | same | `spentVnd` | budget | OK |
| "Left over" 760.000 ₫ | same | `plannedVnd` − `spentVnd`; negative shown with "−" in the late colour (L-10) | budget | DERIVED (display subtraction only) |
| "Penalties" 150.000 ₫, 50.000 ₫ | same | `faultPenaltyVnd` (the fault-tier penalty from rules, summed for a cycle); `penaltyVnd` is the over-limit deduction and is never shown or added here | budget, rules | OK (L-10, ADR 0098) |
| "View details" / "Hide details" | none (opens and closes the row) | none | web | LOCAL |
| Detail tile per category: name, "spent / limit ₫", bar, colour by priority | same history route | `categories[]` in plan order: `name`, `spentVnd`, `limitVnd`, `priority` (`need` accent, `want` gold) | budget | OK |
| "Export to Google Sheets" on a row | `POST /api/sync/export/periods`, then a reload of `GET /api/sync/export/periods` | `SheetPeriodExportRequestSchema` `{ mode: "cycle", cycleId }` or `{ mode: "week", cycleId, weekIndex }`; `SheetPeriodExportsResponseSchema` `periods[]` | sync | OK (#1166, ADR 0097) |
| "Exported · open spreadsheet" link per row | `GET /api/sync/export/periods` | `SheetPeriodExportsResponseSchema` `periods[]` matched by `mode`, `cycleId`, `weekIndex` (`null` for a cycle): `url`; a period never exported is absent | sync | OK, DERIVED (match only) |
| "Export all to Google Sheets" / "All exported" | `POST /api/sync/export/periods` `{ mode }` (no `cycleId`: every listed period of the mode); label from `GET /api/sync/export/periods` | `periods[]` of the mode covers every listed row (`total` of the mode's list) | sync | OK, DERIVED |
| Export tabs "summary, categories and transactions" named in the help line | `POST /api/sync/export/periods` | one spreadsheet per period with the three tabs (ADR 0097; transactions from `GET /budget/history/export`, `BudgetHistoryExportResponseSchema`, internal to sync) | sync, budget | OK |
| Export without a linked Google account, failed export | `GET /api/sync/status`; 409 `not_linked`, 502 `source_unavailable`, `export_failed`, 404 `period_not_found` | `SyncStatusResponseSchema` `links[target=sheets].state` | sync | OK (L-10, as Q-Z of the timetable) |
| Help line, labels, mode names | locale text | none | web | OK |
| Companion bubble | as the overview (`POST /api/ai/remarks`, `screen: "budget"`, the overview facts) | `RemarkRequestSchema`, `RemarkResponseSchema` | ai | OK |
| Loading, error with retry (also 502 `source_unavailable` when rules cannot be read; never a zero for an unknown value) | the history route of the mode | `ScreenState` with new keys `stateKeys("budget.history")` | web | OK (as Q-AE) |
| Empty (no cycle: 404 `budget.cycle_not_found`; no closed period: `total` 0) | same | none | web | OK (L-10) |

Route-contract test (`services/gateway/test/route-contract.test.ts`): `GET /api/budget/history/cycles`, `GET /api/budget/history/weeks` (#1167) and `POST /api/sync/export/periods`, `GET /api/sync/export/periods` (#1166) validate against their schemas; with `GET /api/budget/overview`, `GET /api/settings`, `GET /api/sync/status` and `POST /api/ai/remarks` (already covered) every route of the tab is in the test. The whole-history `POST /api/sync/export` `{ kind: "history" }` (ADR 0055) is not used by this tab. The builder adds nothing.

Demo seed for the tab (history part of B-36, delivered by #1167, `services/budget/src/demo-seed.ts`, fault points and penalties written to the rules store of the dev runner), with `DEMO_NOW` 28/11 09:35. By cycle: "Cycle 3 · 19/10 – 15/11 · Closed 15/11 · 2 clean weeks" 10.000.000 / 9.240.000 / 760.000 / 150.000; "Cycle 2 · 21/09 – 18/10 · Closed 18/10 · 3 clean weeks" 10.000.000 / 9.810.000 / 190.000 / 0; "Cycle 1 · 24/08 – 20/09 · Closed 20/09 · trial mode" 9.000.000 / 8.650.000 / 350.000 / 0. By week (13 closed weeks, the artboard draws the first five): "Week 1 of this cycle · 16 – 22/11 · clean week" 2.500.000 / 660.000 / 1.840.000 / 0; cycle 3 week 4 "09 – 15/11 · clean week" 2.380.000 spent; week 3 "02 – 08/11 · 4 fault points" 2.410.000, penalty 50.000; week 2 "26/10 – 01/11 · clean week" 2.150.000; week 1 "19 – 25/10 · 6 fault points" 2.300.000, penalty 100.000; each week budget 2.500.000. The category tiles use the five seed categories in plan order (week limits 800.000, 300.000, 600.000, 400.000, 400.000). The export uses the fake Sheets client of the dev runner and a made-up spreadsheet URL; the sample bank accounts stay made up.

Definition of done for the builder (MW-280, #678): artboard `Budget`, tab "History", compared with the runner at 1440, 820 and 390 px, light and dark, `vi` and `en`, modes "By cycle" and "By week", one row opened, one row exported and not exported, "All exported", loading, empty, error and unlinked Google. Routes: `GET /api/budget/history/cycles`, `GET /api/budget/history/weeks`, `GET /api/budget/overview` (`cycle.id`), `GET /api/sync/export/periods`, `POST /api/sync/export/periods`, `GET /api/sync/status`, `GET /api/settings`, `POST /api/ai/remarks`. Contract types only (`CycleSummary`, `WeekSummary`, `HistoryCategory`, `SheetPeriodExportRequest`, `SheetPeriodExport`). New locale keys in `vi` and `en` under `budget.history.*` (title, help line, mode group and its label, the four figure labels, row titles and sub-lines, details toggle, export, exported link, export all, all exported, empty, unlinked note, export error per code) and `stateKeys("budget.history")`.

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
| Bank-mail settings per account: sender address, subject keyword, memo pattern, test state | `GET`/`PUT /api/ingest/bank-mail-settings/:accountId`, `POST .../test` | `BankMailSettingListResponseSchema`, `SaveBankMailSettingRequestSchema`, `BankMailSettingResponseSchema` | ingest | OK (ADR 0079) |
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
| Answer a quick reply | `POST /api/notify/questions/answer` | `AnswerQuestionRequestSchema`, `AnswerQuestionResponseSchema` `accepted` | notify | OK (B-33 closed by #1129) |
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

Artboards: `Settings`, `Expressions`, `Character`. One page: a section menu (`<nav>` with the "Settings" heading and eight section buttons, `aria-current="page"` on the open one) beside `main` (max 800 px), then the shared companion panel. At 1440 px the menu is a left column (max 240 px) and the companion sits to the right; at 820 and 390 px the menu wraps into rows of pills above `main` and the companion sits below `main`. The open section is browser state; the canvas sections are `look`, `expr`, `cmd`, `time`, `contract`, `model`, `channels`, `privacy`. Issues: #685 (look, expr, the menu), #686 (cmd), #687 (time, contract), #688 (model, channels), #689 (privacy).

### Look and forms of address, expressions by situation (MW-287, #685)

Rows checked against `main` at `59f1531`. `GET /api/settings` answers `values` as `record<SettingKey, unknown>` with registry defaults filled in by identity; the web parses each value with `SETTINGS[key].schema` from `packages/contracts` (never a local schema). Every change is saved at once with `PUT /api/settings` `{ key, value }` (`UpdateSettingRequestSchema`, response `UpdateSettingResponseSchema`); the canvas has no Save button for these sections.

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Section menu: eight labels and the open section | none | none | web | LOCAL |
| Appearance: four skin cards (full-length figure of each skin and its name), selected card outlined | `GET /api/settings` | key `appearance.skin` (`SkinSchema`: `navy`, `hanfu`, `silver`, `street`) | identity | OK; demo value `navy` (registry default) |
| Appearance: pick a skin (applies to the whole site at once) | `PUT /api/settings` | `{ key: "appearance.skin", value }` | identity | OK |
| Appearance: figure on each skin card | private art `/art/<key>`: `dress-full`, `hanfu-full`, `silver-full`, `street-full` | none | web | LOCAL; the artboard passes no dark flag, so the cards show the light figure in both modes |
| Appearance: note that light and dark are switched in the top bar | none | none | web | LOCAL (no mode control here: the dark switch is in the top bar only) |
| Forms of address: three groups (wife calls you, wife calls herself, you call your wife) with their terms in order | `GET /api/settings` | keys `persona.address_user`, `persona.self_reference`, `persona.wife_label` (`PersonaListSchema`), the array of the current UI locale, each `PersonaTermSchema` `text`, `enabled` | identity | OK |
| Forms of address: terms when the stored list is the registry default (`{ vi: [], en: [] }`) | none | none | web | DERIVED from the locale keys `persona.default.<field>` (on) and `persona.offered.<field>` (off), as `apps/web/lib/persona.ts` does today; demo uses these |
| Forms of address: term on or off (a tap on the term), add, edit (pen), remove (×) | `PUT /api/settings` | `{ key: "persona.<field>", value: PersonaList }`; both locale arrays are written, only the current one changes; `text` 1 to 40 characters, at most 30 terms per locale | identity | OK |
| Forms of address: a group with no term | none | none | web | LOCAL: only the "+ Add" button remains (canvas logic) |
| How strict your wife is: value and name ("3 / 5 · Balanced"), slider 1 to 5 | `GET`/`PUT /api/settings` | key `ai.persona_strictness` (integer 1 to 5) | identity | OK; demo value 3 (registry default); read by ai for the tone |
| Expressions: set (Chibi, Blue hair, Silver hair), selected chip filled | `GET`/`PUT /api/settings` | key `appearance.expression_set` (`ExpressionSetSchema`: `chibi`, `blue_face`, `silver_face`) | identity | OK; demo value `chibi` |
| Expressions: seven situation rows (title, note, picture, select) | `GET`/`PUT /api/settings` | key `appearance.expression_map` (`ExpressionMapSchema`), states in `ExpressionStateSchema` order, values from `ExpressionKeySchema` | identity | OK; demo value `DEFAULT_EXPRESSION_MAP`, equal to the canvas |
| Expressions: picture of a row | private art `/art/<set>-<key>` (for example `blue-face-joy`, `expressionArtKey`) | none | web | LOCAL |
| Companion bubble on Settings | none: the fixed sentence `settings.companion` from the locale files (decision Q-M); the panel does not call `ai` on `/settings` | none | web | LOCAL |
| Whole screen loading and error | `GET /api/settings` failed or pending | none | web | LOCAL (`ScreenState`, MW-193 decision) |
| A change that fails to save | `PUT /api/settings` error | the saved value is restored and one alert line with "Try again" shows under the card heading (decision Q-O) | identity | LOCAL |
| The bot uses the forms of address in its replies ("I will mix them" in the bubble) | none | `services/ai/src/chat/persona.ts` reads only the locale keys `ai.persona.address.*`, never the three persona settings | ai | F (gap B-38), does not block the screen |

Known note: 1024 px is not a required width for Settings; the menu stays a left column there and main may be narrower than 800 px. Left as is.

### Chat commands (MW-288, #686)

Rows checked against `main` at `59f1531`. Section `cmd` of the `Settings` artboard: three cards in this order, "Your commands" (with the two-step form), "System default commands", "Try a command". Needs the section menu of #685 on `main` first (today `/settings` is a placeholder); the old `/settings/commands` page redirects to `/settings?section=cmd` in the same PR (L-2 rule). Built-ins are no longer edited on the web: the override editor of `apps/web/components/commands-view.tsx` and the local built-in list in `apps/web/lib/commands.ts` go away (60-web section 11: system commands are read-only and always on).

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Own commands: list rows (switch, `/name`, kind chip, body text, Edit, Delete) | `GET /api/ai/commands/custom` | `ListCustomCommandsResponseSchema` `data.custom[]`: `name`, `kind`, `enabled`, and the body from `template` (prompt), `expressionKey` (mood) or `/<target> <presetArgs>` (shortcut) | ai | OK for the read; but the store is in memory only (gap B-39) |
| Own commands: kind chip text | none | `CustomCommandKindSchema` value mapped to the locale title of the kind | web | DERIVED |
| Own commands: body line of a row | none | see the first row; the canvas shows the body, not `description` | web | DERIVED; Q-P (what fills the required `description`) |
| Own commands: empty list | none | `data.custom` is empty | web | LOCAL text |
| Own commands: switch on or off | none (needs a replace route) | `CustomCommandInputSchema.enabled` | ai | R (gap B-34) |
| Own commands: create (Step 1 kind cards, Step 2 name and body, live preview, Save) | `POST /api/ai/commands/custom` | `CustomCommandInputSchema` (request); response `{ ok, data: {} }` has no schema | ai | C (G-C1 for the response); Q-P, Q-Q |
| Own commands: "name already taken" and other refusals before Save | `POST /api/ai/commands/custom/try` (validates only), plus a local check against both lists | 422 body `{ ok: false, error: CommandRegistryErrorCode }`, not `ApiErrorSchema`; no schema | ai | C (G-C1) |
| Own commands: form preview sentence | none | none | web | LOCAL (locale template filled with the draft name and body, canvas logic) |
| Own commands: edit (same form, title "Edit command /name", may rename) | none (needs a replace route) | `CustomCommandInputSchema` | ai | R (gap B-34); the web's delete-then-create workaround is not atomic and is not accepted |
| Own commands: delete (immediate, no confirmation on the canvas) | `DELETE /api/ai/commands/custom/:name` | response `{ ok, data: {} }` and 404 `not_found` have no schema | ai | C (G-C1) |
| Own commands: a write that fails (limit `too_many_custom`, `duplicate_name`, `unknown_target`, `shortcut_loop`, network) | the write route's error | error code as above | ai | LOCAL alert line under the card heading with "Try again" (Q-O rule of MW-287); codes have locale keys `commands.error.*` |
| System commands: rows (`/name`, "or /alias", description, group chip), always on, read-only | none | `CommandDefinitionSchema` has `name`, `aliases`, `descriptionKey`, `enabled`, but no group, and no route lists the built-ins | ai | R (gap B-40). `GET /api/notify/commands/suggest` is not a substitute: prefix search only, no aliases or group, and `commandSource` is wired nowhere, so it is not mounted |
| System commands: description text | none | `descriptionKey` `commands.desc.<id>` rendered from the web locale files | web | DERIVED once B-40 lands; locale text must match the canvas wording |
| System commands: the set itself (canvas 25, ai 24) | see B-40 | ai `BUILTIN_COMMANDS` | ai | Q-R (`/appeal`, canvas aliases) |
| System commands: chip "Always on · cannot be edited" | none | none | web | LOCAL |
| Try a command: input and result sentence | none | none | web | DERIVED from the two lists above (canvas logic: not a command, unknown, switched off, or "I understand this as the command /x: <description>"); no route needed |
| Companion bubble on Settings | none | none | web | LOCAL (fixed locale sentence, Q-M decision) |
| Whole section loading and error | `GET /api/ai/commands/custom` and the B-40 route pending or failed | none | web | LOCAL (`ScreenState`) |

### Other sections

| Value or action | Gateway route | Contract schema and field | Service | Status |
| --- | --- | --- | --- | --- |
| Own commands: list (name, group, description, on or off) | `GET /api/ai/commands/custom` | `ListCustomCommandsResponseSchema` (`enabled` per command) | ai | OK (B-34 and B-39 closed by #797; own commands persist in `commands.custom`, sample `/hop` seeded) |
| Own commands: create (two steps, three kinds), preview | `POST /api/ai/commands/custom`, `POST /api/ai/commands/custom/try` | `CustomCommandInputSchema`; reply `CustomCommandMutationResponseSchema`, errors `CommandRouteErrorResponseSchema` | ai | OK (G-C1 closed for these routes by #797, ADR 0045) |
| Own commands: edit, switch on or off (one atomic call) | `PUT /api/ai/commands/custom/:name` | `ReplaceCustomCommandRequestSchema`, `CustomCommandMutationResponseSchema` | ai | OK (B-34 closed by #797) |
| Own commands: delete | `DELETE /api/ai/commands/custom/:name` | `CustomCommandMutationResponseSchema`, `CommandRouteErrorResponseSchema` | ai | OK |
| System commands: name, aliases, description key, on or off, group | `GET /api/ai/commands/system` | `ListSystemCommandsResponseSchema` | ai | OK (B-40 closed by #797) |
| "Try a command" result | none | none | web | DERIVED locally from the own and system command lists, no route (OK) |
| Time zone: saved zone, choices | `GET`/`PUT /api/settings` | key `calendar.time_zone` | identity | OK |
| Time zone: what was re-synced after a change | `GET /api/settings/time-zone-switch` | response schema missing | identity | C |
| Browser time zone | browser | none | web | LOCAL |
| Quiet hours and digest times | `GET`/`PUT /api/settings` | keys `notify.quiet_hours`, `notify.morning_digest_time`, `notify.evening_digest_time` | identity | OK |
| Commitment (read-only): cycle, signed date, each part with a link | `GET /api/contracts/status` | `CommitmentContractSchema`; wrapper local | rules | C |
| Model and key: masked key, provider, current model, key valid | `GET /api/keys` | `LlmKeyViewSchema` `provider`, `model`, `valid`; response wrapper local | ai | C |
| Model and key: new key and test call | `POST /api/keys` | `SaveLlmKeyRequestSchema` | ai | C for the response |
| Models this key can use, tags, list updated at | none | none (catalog is internal to ai) | ai | R (gap B-35) |
| Chat channel: Telegram status | `GET /api/notify/channels/telegram` | `TelegramChannelStatusResponseSchema` | notify | OK |
| Chat channel: Discord status | `GET /api/notify/channels/discord` | `DiscordChannelStatusResponseSchema` | notify | OK |
| Chat channel: "Send a test message" | none | none | notify | R (gap B-03) |
| Bank mail: forwarding address | `GET /api/ingest/forwarding/address` | `ForwardingAddressResponseSchema` | ingest | OK |
| Bank mail: "N of M accounts read the test mail" | `GET /api/ingest/bank-mail-settings` | count of `testState` in `BankMailSettingListResponseSchema` | ingest | OK (ADR 0079) |
| Calendars: Google and Apple status | `GET /api/sync/status`, `GET /api/sync/calendar/status` | see calendar connection | sync | C |
| Consents: list, revoke, camera blocked notice | `GET /api/consents`, `DELETE /api/consents/:kind`, browser permission | `ConsentListResponseSchema`; camera state LOCAL | identity | OK |
| Account: sign-in Gmail address | `GET /api/me` | `UserSchema.email` | identity | OK |
| Account: sign out | `POST /api/auth/sign-out` | no body used | identity, gateway | OK (B-01 closed by #782) |
| "Open first-time setup again" | navigation | none | web | OK |

## Contract and route problems that cut across screens

- **G-C1 (blocking):** most read routes the web needs return a service-local type and have no response schema in `packages/contracts`, so the web cannot use contract types and the route-contract test (`60-web.md` acceptance 7) cannot validate them. Routes: `GET /budget/sheet`, `/budget/transfers`, `/budget/plan/checks`, `/budget/over-limit`, `/bank-mail-settings`, `/routines`, `/timetable-rows`, `/timetable-rows/day/:date`, `/days-off`, `/checklist`, `/weeks/current`, `/weeks/:id/review`, `/sessions/active`, `/sessions/:id`, `/wake/today`, `/sync/calendar/status`, `/channels/telegram`, `/commands/suggest`, `/onboarding/checklist`, `/settings/time-zone-switch`, `/contracts/status`, `/keys`; and the request or response of `POST /remarks` (issue #787), `POST /faults/:id/answer`, `POST /tasks/:id/finish-early`, `/leave`, `POST /budget/transactions/:id/category`, timetable row writes, `DELETE /commands/custom/:name`, the responses and 422 error bodies of `POST /commands/custom` and `POST /commands/custom/try`. Changing contracts needs an ADR.
- **Demo seed (blocking for parity):** the demo seed does not hold the canvas sample data (for example the canvas categories Food `AU`, Transport `DL`, Housing and bills `NH`, Eating out `AN` with their cycle amounts, the 16/11 to 13/12 cycle of 10.000.000 ₫, the six blocks of 28 November). The seed must be aligned, with a made-up bank account only, before value-by-value parity is possible (gap B-36).

## Backend gaps

Each gap must be closed by a backend issue that merges before the web issue of that screen starts.

| Id | Gap | Screens | Owner |
| --- | --- | --- | --- |
| B-01 | Closed by #782: `POST /api/auth/sign-out` ends the session and clears `mw_session` | top bar, settings | identity, gateway |
| B-02 | Closed by #792 and #793 (contract codes, redirect routes, public gateway routes); dev runner and demo wiring and the gateway cookie followed in B-52 | sign-in | identity, gateway, contracts |
| B-03 | Code direction and confirm routes delivered by MW-361 (#918, ADR 0068). Left: the "Send a test message" route of Settings | setup step 3, settings | notify |
| B-04 | Closed by MW-384 (#954, ADR 0074): `POST /onboarding/steps` with `receipt_email_commitment`; the forwarding confirmation is `forwarding_confirmation` | setup step 4 | identity, contracts |
| B-05 | No route to list, add, edit or delete a bank account with request and response schemas (`BankAccountListResponseSchema` exists unused; `GET /budget/overview` `bankAccounts` lists the draft's accounts but cannot tell the placeholders from entered ones) (kind, nickname, code, bank BIN, full number never returned, holder, mail sender, subject keyword); the first cycle draft already holds three placeholder accounts (`spending`, `savings`, `penalty_savings` with `sampleBankDetails`, made when `qa_templates` completes) which must never appear as entered accounts: the accounts made in setup replace them in the draft and the sheet. Issue MW-379 (#949); the sheet accounts tab is read-only and lacks the managed categories and the computed amount per cycle, issue MW-387 (#957) (re-checked at `10e5e32`) | setup step 4, budget sheet | budget, contracts |
| B-06 | Closed by MW-381 (#951, ADR 0073): `GET /forwarding/address` and `GET /forwarding/pending` are mounted and have response schemas | setup step 4, settings | ingest, gateway, dev-runner, contracts |
| B-07 | Closed by design (MW-269 prep): the `Onboarding` artboard shows five fixed commitment lines (locale text), not the contract summary, so no preview route is needed; the cycle to sign comes from `GET /api/budget/overview` `cycle.id` | setup step 5 | none |
| B-65 | Closed by MW-382 (#952, ADR 0079): the ingest bank-mail routes are mounted, have contract schemas and check the account against budget. Confirming the account from the test receipt is MW-380 (#950) | setup step 4, budget sheet | ingest, dev-runner, contracts |
| B-66 | Closed by MW-385 (#955, ADR 0082): `identity` reads the accounts from `budget` and the test states from `ingest`. Left for the web: add `bank_accounts` to the items of step 4 | setup step 4 | identity, contracts |
| B-67 | Closed by MW-466 (#1093, ADR 0088): the test result serves the memo of the test mail as `testReadMemo`. The DKIM result is served since ADR 0081 | setup step 4 | ingest, contracts |
| B-68 | No bank list: the select needs bank names with their NAPAS BIN (`BankAccountSchema.bankBin`) and, per bank, the sender addresses of the admin map; `GET /sender-map` has no bank name. Issue MW-378 (#948) | setup step 4, budget sheet | identity or budget, contracts |
| B-69 | Delivered by MW-386 (#956, ADR 0077): `POST /onboarding/finish` validates against `FinishSetupResponseSchema`. Left: #667 adds it to the gateway route-contract test | setup step 5 | identity, contracts |
| B-70 | Closed by MW-388 (#958): the demo seeds accounts at setup steps 4 (`/demo-login/bank-mail`) and 5 (`/demo-login/commitment`) and delivers a made-up test receipt (`GET http://127.0.0.1:4101/bank/test-receipt`); values in `README.md` | setup steps 4 and 5 | dev-runner |
| B-08 | No lateness on a checklist task (minutes late) | home, schedule today | schedule |
| B-09 | Home part closed by #852 (ADR 0057). Overview part closed by #865 (ADR 0061): `cycleSpentVnd`, `cycleRemainingVnd`, `todaySpentVnd`, per-category `cycleSpentVnd` and `cycleRemainingVnd`, open unknown spend counted in the totals (#872, #875). Transactions tab: closed by design (MW-276 prep), the artboard has no way to pick a day, week or cycle other than the current ones, so the current totals suffice; the money-in totals are B-56 | home, budget overview, budget transactions tab | budget |
| B-10 | Home part closed by #856 (opened time, urgency, `task_late` and `calendar_not_connected` kinds, web title keys; ADR 0058). Still missing for To do: no "already messaged" flag, no done-today count, no next-digest preview; budget, rules, schedule and identity never publish their items to notify (only sync does), and the producers' title keys are not in the web locale files | home, to do | notify, budget, rules, schedule, identity, contracts |
| B-11 | No lunar date route (month grid and today's lunar date) | schedule | schedule |
| B-12 | Calendar connection lacks Apple connect, disconnect, account email, next auto sync time, event links and the reconciliation counts with "reconcile again". Setup step 3 also needs: Apple connect with Apple ID and app-specific password, a test event written to the "My Wife" calendar for Google and Apple with its result, and the Google OAuth return landing back on `/onboarding` step 3 | schedule calendar connection, setup, settings | sync |
| B-13 | No undo of "Finished early" or "Ask for leave" (the canvas shows "Undo") | schedule | schedule, or owner question |
| B-14 | No weekly fault point total, tier reached, scale maximum, clean-week streak or reason quota left | schedule, budget faults | rules |
| B-15 | Closed by #657 (MW-259): the gateway forwards `/routines`, `/days-off`, `/sleep`, `/special-modes`, `/subtasks` to schedule | routines, timetable sheet, schedule week | gateway |
| B-16 | No route to delete a timetable row. Deleting a monitored row is a lowering (spec 20 section 1a): it waits as a pending removal until the next week start and can be cancelled | timetable sheet | schedule |
| B-17 | Closed by design (MW-272 prep): the server checks every row save and answers 422 `schedule.row_invalid` with the field of each problem; the problems box lists those. The problem shape still needs its schema (B-50) | timetable sheet | schedule |
| B-18 | Closed. Timetable part by #837 and ADR 0055 (export wired in sync and the dev runner with a fake Sheets client, `url` and `exportedAt`, last export read back, schemas). History part by #1166 (#1164) and ADR 0097: export of one cycle or week or every period of a mode, export state per period, one spreadsheet per period with summary, categories and transactions tabs | timetable sheet, budget history | sync, budget, contracts |
| B-19 | Closed by #1150 (ADR 0095): the log has an entry for a finished pomodoro, the completed block, finish early, stop with a reason and silence, and reason and silence entries carry fault points | focus session | monitor, schedule, rules, contracts |
| B-71 | Closed by #737 (ADR 0083): hard heartbeat events open a reason ticket, and `GET /tickets/open` names its `signal` | focus session | monitor, contracts |
| B-72 | Closed by #1038 and #1055 (ADR 0086, ADR 0087): `POST /sessions/:id/pause` and `/resume` stop the work clock and pause monitoring | focus session | schedule, monitor, contracts |
| B-73 | Closed by #1149 (ADR 0094): `DayBlockOccurrenceSchema` `pomodoroIndex` and `pomodoroCount` | focus session | schedule, contracts |
| B-74 | Closed by #1149 (ADR 0094): schedule `POST /sessions/start` has request and response schemas; both it and `GET /api/monitor/sessions/:id/summary` are in the route-contract test | focus session | schedule, contracts, gateway |
| B-75 | Closed by #1041 and #1148: the deep work block is seeded current with no session, sized to three pomodoros; `runningSession` seeds one running pomodoro | focus session, home | schedule, dev-runner |
| B-76 | Closed by #1149 (ADR 0094): `POST /sessions/:id/stop` takes an optional `reason` kind and schedule stores it | focus session | schedule, contracts |
| B-20 | Unknown expense closed by #865: `AnomalyViewSchema.expense` (`amountVnd`, `occurredAt`, `memo`, `offeredCategoryIds`). Still open for the unusual transactions tab: the other anomaly kinds have no amount, time or title | budget unusual transactions | budget, contracts |
| B-21 | A fault has no fact line (block, interval) and a penalty has no week reference | budget faults | rules |
| B-22 | No evidence catalogue (accepted evidence kinds per fault type) | budget faults | rules |
| B-23 | No reward route (clean days so far, reward unlocked, date, amount) | budget faults | rules |
| B-24 | Delivered by MW-375 (#940, ADR 0072): write-off and mark-as-paid routes, debt response schema, `dueAt: null` for a debt added without a date (B-64), and the two artboard debts in the demo seed (B-36, debts part) | budget debts | budget |
| B-25 | Closed. #640 added `GET /budget/history/weeks`, `/cycles` (paged) and `/budget/history/export`; #1167 (#1163) and ADR 0098 added their contract schemas and route-contract entries, the last day, trial flag and clean weeks of a cycle, the cycle sequence of a week, fault points and the fault-tier penalty from rules, and the per-category breakdown | budget history | budget, rules, contracts |
| B-26 | Budget sheet has no cycle and weeks section: cycle total, split mode, per-week limits with dates, remainder to the last week, week check | budget sheet | budget |
| B-27 | Sheet edits only allow category `name` and `cycleLimitVnd`; code, priority, kind, managing account, add and delete are missing | budget sheet | budget |
| B-28 | No route to read or edit the unlock condition of the penalty savings fund | budget sheet | budget, rules |
| B-29 | No "try a point total" calculation route for the penalty tiers | budget sheet | rules |
| B-30 | Routines are a fixed starter set: no add, rename or delete, and the `routine.commit.<routine>` settings are not in the registry | routines | schedule, identity |
| B-31 | No per-day done or missed history for the routine week strip | routines | schedule |
| B-32 | The inbox does not hold the user's own messages, so the conversation cannot be shown | messages | notify, ai |
| B-33 | Closed by #1129: `POST /api/notify/questions/answer` (`AnswerQuestionResponseSchema`); the first reply publishes `notify.reply_received` and the owning service applies it (a budget category answer closes the anomaly and books the spend) | messages | notify |
| B-34 | Closed by #797 for edit and switch (`PUT /api/ai/commands/custom/:name`); a "try a command" result route is still missing | settings | ai |
| B-39 | Closed by #797: own commands and overrides persist in `commands.custom` and `commands.overrides`; sample `/hop` seeded | settings | ai |
| B-40 | Closed by #797: `GET /api/ai/commands/system` lists every system command with its group | settings | ai |
| B-35 | No route lists the models a key can use with the list update time | settings | ai |
| B-36 | Demo seed and the canvas sample data. Home: delivered (schedule rows #814 and #846, six action items #856, demo clock on the budget service and the cycle pinned to 16/11 to 13/12 at week 2 with 260.000 ₫ spent this week #668). Schedule part: #808. Budget overview part (#673): delivered by #869 (five canvas categories, the canvas ledger, one open unknown expense, a 50.000 ₫ penalty due 30/11 in rules). Budget transactions part (#674): delivered by #883 (canvas times and memos, the 16/11 cycle funding receipt, cycle 4, account `CT`). Budget debts part (#677): delivered by MW-375 (#940). Budget history part (#678): delivered by #1167 (three past cycles and the closed weeks of the artboard, with fault points and penalties in rules). | all | budget, schedule, rules, notify |
| B-37 | No route gives today's routine rows (wake-up, meals, bedtime) with their state and reminder time, so the home wheel and the schedule day cannot show them beside the tasks | home, schedule today | schedule |
| B-38 | The ai persona ignores `persona.address_user`, `persona.self_reference` and `persona.wife_label`: the system prompt always uses the locale keys `ai.persona.address.*`, so the forms of address edited in Settings never reach the bot. The registry default is empty and the defaults live only in the web locale files, so ai needs the same defaults. Does not block the Settings screen (every value it shows has a route) | settings, messages | ai |
| B-41 | Closed by #802 (ADR 0046). No day view of the timetable with per-occurrence state. The schedule day list, the running card and the details need, for each block of a date: the row id, the task (or routine occurrence) id used by `finish-early`, `leave` and sessions, `start`, `end`, `name`, `type`, `monitored`, the state (`done`, `missed`, `in_progress`, `upcoming`, `finished_early`, `leave_requested`, `leave_granted`), minutes late (B-08), and for a routine block its routine id, check-in kind (wake photo, reminder) and reminder time (B-37). Today timetable rows and plan tasks are two unlinked stores (`PlanTask` has no row id; `/timetable-rows/day/:date` has no state). Proposal: extend `GET /api/timetable-rows/day/:date` with an `occurrence` object per block, response schema in contracts (ADR, with #722) | schedule today, home | schedule, contracts |
| B-42 | Closed by #804 (ADR 0047). No per-day outcome for a date range (all done, something late, in progress, nothing yet) for the day strip, the week tab colours and the month tab dots. Proposal: a new read route for the days of a date range, under timetable-rows, with from and to dates; its name is decided in the backend issue. It returns per date the outcome and, for the week tab, the B-41 occurrences; response schema in contracts | schedule | schedule, contracts |
| B-43 | Closed by #805 (ADR 0048); B-14 closed for the schedule card, still open for the budget fault tiles. The weekly review cannot fill the review tab: it refuses the open week (409 `schedule.review_not_ready`) while the canvas shows the current week so far; it has no late count (#221), no focus minutes, no planned count per day, no fault scale maximum (B-14) and no "went well" or "watch out" notes (message keys with parameters, chosen by code). Response schema missing (G-C1) | schedule review | schedule, rules, contracts |
| B-44 | `POST /tasks/:id/finish-early` and `POST /tasks/:id/leave` have no request or response schema (part of G-C1); issue #806 | schedule | schedule, contracts |
| B-45 | `GET /sync/calendar/status` has no schema and no connection state per provider (the schedule slice of B-12); issue #807 | schedule | sync, contracts |
| B-50 | Timetable row and day-off routes have no contract schemas (the timetable slice of G-C1): row list, open, save, create, cancel-pending, the 422 problem details (codes `required`, `end_before_start`, `overlap`), the days-off request and response. `DayBlockSchema.pendingChange` is `z.null()` while the service returns the pending change, so `GET /timetable-rows/day/:date` and `/days` fail their schema for a row with a pending lowering. `DELETE /days-off/:date` accepts a past date | timetable sheet, schedule | schedule, contracts |
| B-51 | Demo seed: wake-up ends 06:40 and bedtime 23:30; the Timetable and Routines artboards draw 06:45 and 23:15 | timetable sheet | schedule |
| B-53 | Closed by #855 (ADR 0059). `POST /tasks/complete` (and `POST /tasks/start`) answered `{ ok, data: { task } }` with no response schema of its own in `packages/contracts`, so the route-contract test cannot validate it (slice of G-C1) | home | schedule, contracts |
| B-52 | Closed by #844: the dev runner passed identity no provider, web URL or first admin, the demo user was not on the allowlist, the start route answered 503 without a provider, and the gateway did not forward the `mw_oauth` cookie | sign-in | dev-runner, identity, gateway |
| B-54 | Closed by #868 (ADR 0062): `POST /api/budget/anomalies/:id/category`. Was: no web route answers an open unknown expense with a category. `POST /budget/transactions/:id/category` only corrects a booked transaction and refuses one with no category (409 `budget.reclassify_not_allowed`); the answer comes only through the chat reply (`notify.reply_received`). `AnswerCategoryQuestionRequestSchema` and its response exist unused | budget overview, budget unusual transactions | budget, contracts |
| B-55 | Closed by #864. Was: the demo remark provider of `ai` answers only the screen `home`, so the Budget companion bubble cannot show the canvas sentence in the demo | budget | ai |
| B-56 | Closed by #883 (ADR 0063): confirmed funding receipts are `cycle_funding` rows of `transactions[]` with `fundingCode`, and the overview has `todayInVnd`, `weekInVnd`, `cycleInVnd`. Was: a funding receipt had no time or code and never appeared in the overview, and there was no money-in total | budget transactions tab | budget, contracts |
| B-57 | Delivered by MW-361 (#918, ADR 0068): the bot services are mounted by `notify` `main.ts` and the dev runner. Left: a fake Telegram and Discord API for the demo and e2e (B-63) | setup step 3, settings | dev-runner |
| B-58 | Delivered by MW-361 (#918): channel connect, status and confirm schemas are in `packages/contracts` | setup step 3, settings | notify, contracts |
| B-59 | Delivered by MW-362 (#919, ADR 0070): identity reads `linked` from notify's channel status for `connect_channel` and a valid `primary` key from ai's `GET /keys` for `llm_key`; a secret stored with `PUT /secrets/llm_key` no longer counts | setup steps 3 and 5 | identity, notify, ai |
| B-60 | Delivered by MW-362 (#919, ADR 0070): `time_zone` is a required setup item, recorded by the confirm (`PUT /api/settings` `calendar.time_zone`) and enforced by `POST /onboarding/finish`. Left: #666 (MW-268) must add `time_zone` to `STEP_ITEMS[3]` in `apps/web/lib/onboarding.ts`, with a test | setup step 3 | identity, contracts |
| B-61 | Closed by #920: `POST /keys` (ai) answers every refusal as `ApiErrorSchema` `{ code }` (`ai.invalid_request`, `ai.provider_unknown`, `ai.secrets_unavailable`, `ai.key_save_failed`) | setup step 3, settings | ai |
| B-62 | Delivered by MW-364 (#921): push routes, the VAPID public key route and the response schemas (ADR 0069) | setup step 3, settings | notify, contracts |
| B-63 | Delivered by MW-367 (#924): `connections@example.test` starts at step 3; in the demo a made-up key answers `anthropic` with 4 models and made-up bots link without Telegram or Discord (values in `README.md`) | setup step 3 | dev-runner |
| G-C1 | Response and request schemas missing in `packages/contracts` for the routes listed above (needs an ADR) | all | architect |

## Questions for the owner

- **Q-AQ, Q-AR, L-8 (focus session; answered A, Q-0029, see `docs/decisions.md` 2026-12-18):** "Ask for leave" while a session runs stops it and keeps the reason (not a leave; existing rules decide fault points; gap B-76). The urgent prompt shows the four drawn chips: restroom `restroom`, urgent phone call `interruption`, water `water`, other `other` with no text. The two "Prototype" buttons are not built; the three toggles are kept on the device (small window on, sound on, full screen off); loading shows grey skeletons; an error shows one line with "Try again"; with no monitored block the next block is shown and Start is hidden; a reduced monitoring level adds a note line and the camera reads "Not on"; a refused action shows one line under the actions.
- **Q-A:** The timetable artboard offers four block types (work, study, routine, break) and three monitoring choices (none, without camera, camera on the device). `00-final-decisions.md` and `20-schedule.md` (decisions S12 and S21) define a block as `task` or `routine_block` with one `monitored` flag. Which is right?
- **Q-B:** The messages artboard offers stickers from the active expression set. Is a sticker a chat message the bot stores and answers, or a local decoration only?
- **Q-C (answered A, Q-0017: email only):** The account menu on the `TopBar` artboard shows a name ("Anh"), its initial ("A") and the chip "Signed in · sample account". The user profile holds only the email. Should the name be the Google account name (needs a profile field), the active form of address from `persona.address_user`, or should the menu show the email only? Is the chip text "Signed in" for a real account?
- **Q-D (answered A, Q-0017: controls get a darker border, decorative card borders stay):** The canvas draws card and control borders with hairline tokens (`--mw-line` `rgba(22,32,74,0.12)`). The web test `apps/web/test/theme.test.ts` requires every border and control boundary to reach 3:1 contrast (WCAG AA), which these tokens cannot meet. Which wins: the canvas tokens or the 3:1 rule?
- **Q-E (answered A, Q-0017: "Admin" link in the account menu, admins only):** The canvas top bar and account menu have no entry for the admin page (`50-admin.md`). Where does an admin reach it?
- **Q-F (answered A, Q-0019: typing dots while loading; fallback is the canvas sentence):** The `Companion` artboard draws only a bubble with text. While the remark loads (it can take seconds when a model answers), should the bubble show typing dots (the current web, not on the canvas), stay hidden until the text arrives, or show the localized fallback sentence at once and swap to the remark? The canvas default sentence is "Em ở đây với anh nè."; the web fallback is "Em ở đây với anh. Mình làm từng bước một nhé." and the ai fallback is "Cứ từng bước một nhé, em luôn ở đây.". Which sentence is the fallback?
- **Q-G (answered, Q-0020: one alert line in the card, four error kinds):** The `Login` artboard has no error state, but spec 40 section 1 requires a plain refusal when the address is not on the allowlist, and 60-web rule 8 requires an error state. Proposal: one line inside the sign-in card between the paragraph and the button (`role="alert"`, muted danger colour of the canvas tokens), text from `signin.not_allowed` and one key per other error (suspended account, Google cancelled or failed, service unavailable); the bubble and everything else stay as drawn. Is that the place and are these the states?
- **Q-H (answered, Q-0020: the three files load without a session):** The `Login` artboard shows the logo and the full-length navy character to a signed-out visitor. The web art route serves private art to signed-in users only (401 otherwise), so today the sign-in screen can only show the no-art fallback. Option A: serve the three files `logo`, `dress-full`, `dress-full-dark` without a session (they become reachable by anyone who opens the sign-in page). Option B: keep all art behind the session and show the fallback frame on sign-in (differs from the artboard). Which?
- **Q-I (home):** The "Next up" card shows a large "24:59" at 09:35 for "Deep work block 09:00 to 10:30", which is already in progress. Is it (A) the time left in the current focus session (needs the work-session length and the active session), (B) the time until the next monitored block starts, or (C) the time left in the block (would be 55:00)? What does the card show when no monitored block is left today?
- **Q-J (home):** The artboard lets a tap on a done row mark it not done again (with a sad reaction). `60-web.md` section 5 says only "mark done", and no route reopens a task. Build the undo (backend route first) or mark done only?
- **Q-K (home):** The budget cycle bar is at 9 % with a total of 10.000.000 ₫ and a weekly limit of 2.500.000 ₫. Does it measure the cycle spent over the cycle total, or this week's spent over the weekly limit?
- **Q-L (home):** The wheel holds routine rows (wake-up with a photo, lunch, bedtime). Does a tap on a routine row check it in (`POST /api/routines/checkins`), or are routine rows read-only on Home (wake-up needs its photo)?
- **Q-P (settings, commands):** The canvas form has only a name and one body field, and a row shows the body. `CustomCommandInputSchema` requires `description` in `vi` and `en` (1 to 500 characters each; it is what the Telegram and Discord menus show). Option A (recommended, no contract change): the web writes the body text as the description in both locales. Option B: make `description` optional for custom commands (contracts ADR) and let notify fall back to the body for the menu.
- **Q-Q (settings, commands):** For the mood kind the canvas body is free text ("hào hứng, biểu cảm Vui") and the preview reads "I understand you are feeling <body>". The contract stores `expressionKey` (free string, 1 to 64), which ai echoes back as the expression. Option A: keep one free text field as drawn and store it in `expressionKey`. Option B: a mood word plus a select of `ExpressionKeySchema` (rule 4, typed inputs), which adds a control not on the canvas and a contract field for the mood word.
- **Q-R (settings, commands):** The canvas lists 25 system commands with aliases without underscores (`trogiup`, `luongdung`, `trangphuc`, `cang`, `khieunai`, ...) and includes `/appeal`. ai ships 24 (ADR 0016 aliases with underscores, `su_dung`, `giao_dien`, `cang_thang`, ...) and has no `/appeal`, which matches `00-final-decisions.md` (the fault answer replaces the separate appeal). Recommendation: the rule wins, so no `/appeal` (as for the privacy and timetable artboards); for the aliases, which are behaviour the bot accepts, either (A) change the shipped aliases to the canvas spelling, or (B) keep ADR 0016's aliases and accept that the "or /alias" lines differ from the artboard. The system descriptions follow the canvas wording in both locales either way.
- **Q-S (schedule):** After "Finished early" or "Ask for leave" the canvas shows a confirmation with "Undo". No route undoes either, and spec 20 calls a leave a hard fact stored with its time. Option A (recommended): no "Undo"; the confirmation line stays as drawn without the button. Option B: add undo routes (finish early only while the block has not ended; leave only while it is still `requested`).
- **Q-T (schedule):** The canvas offers "Ask for leave" on the running block's card, but spec 20 and the route allow leave only before a block starts. Option A (recommended): the card follows the block picked with "Details": a running block shows "Finished early" only, a block not yet started shows "Ask for leave" only (with the reason form as drawn), a past block shows neither. Option B: keep both buttons as drawn and show the server's refusal ("the block has already started") under them.
- **Q-U (schedule):** Two small states the canvas does not draw: (1) the camera note on the running card when the running block is not monitored (recommended: hidden); (2) "Open in calendar" when Google Calendar is not connected (recommended: hidden), and the day with no running block (recommended: the running card is not shown and the details card moves up).
- **Q-X (timetable):** The type select draws four choices (Work, Study, Routine, Rest; Study English reads "Study"). The decision of 2026-12-15 keeps the stored type `task` or `routine_block` and says the other three are "visual only, not stored". A select cannot show a choice it does not store. Option A: two choices, "Work" (`task`) and "Routine" (`routine_block`); Study English reads "Work". Option B: store a display label (work, study, routine, rest) on the row with a contracts ADR; rules still read only `type` (routine is `routine_block`, the rest `task`). Recommended: B, the screen then matches the artboard and no rule changes.
- **Q-Y (timetable):** Spec 20 shows a pending lowering of a monitored block on its row with a way to cancel it; the Timetable artboard does not draw it. Proposal: the row keeps its current values and a line under it, in the pending style of the Routines artboard (dashed border), reads "From Mon 30 Nov: 14:00 – 15:00, not monitored" with "Cancel change" (the Routines artboard wording); a deleted monitored row stays with "Removed from Mon 30 Nov" and the same button.
- **Q-Z (timetable):** The export card assumes Google is linked. When it is not (or the export fails), the canvas draws nothing. Proposal: the button is disabled, as in the drawn "fix problems first" state, and the note reads "Connect Google in Calendar connection first" with a link to `/schedule/calendar`; a failed export shows one `role="alert"` line in the note.
- **L-3 (schedule, lead decision proposed):** The tabs live on `/schedule?tab=`; `/schedule/today` and `/schedule/review` redirect there in the same PR. The old month grid at `/schedule/calendar` moves into the month tab and the path is left for the calendar connection screen (#671); until #671 and #670 merge, `/schedule/calendar` and `/schedule/timetable` show the canvas card with the coming-soon text (L-1 pattern), and `/schedule/timetable` may redirect to the current `/schedule/sheet` instead. Applied in #669: `/schedule/timetable` redirects to `/schedule/sheet`.
- **Q-AA (home, lead decision proposed):** States the `Dashboard` artboard does not draw. (1) Wheel chip for `finished_early`, `leave_requested`, `leave_granted`: recommended, reuse the schedule screen chip keys (`schedule.chip.finished_early`, and the leave chips) with the canvas chip style. (2) "Next up" when no monitored block is running but one starts later today: recommended, the card shows that block and the count to its start (the card is called "Next up"). (3) No monitored block left: the card shows one sentence (new keys `home.next.none`, vi "Hôm nay không còn khối nào.", en "No blocks left today.") and "Start focus session" is hidden.
- **Q-AB (home, lead decision proposed):** (1) Order of the "To handle" rows: notify returns items in the order they were first reported and has no order rule; the artboard order (08:02, 08:50, 07:00, yesterday 21:10, yesterday 20:00, 26/11) follows no field. Recommended: urgent first, then newest `openedAt` first; with the demo seed the first two rows swap against the artboard (08:50 before 08:02) and parity accepts that. (2) Call to action labels for the six kinds the artboard does not draw (`fault_pending_reason`, `template_confirmation`, `balance_mismatch`, `cycle_funding`, `channel_unhealthy`, `question_open`): recommended, one generic label (new key `home.todo.cta.open`, vi "Mở", en "Open") until each kind gets a drawn label.
- **Q-AC (budget overview):** 60-web acceptance 5 says each figure of the overview links to the budget sheet; the artboard draws only two links ("Open budget sheet", "Edit in the budget sheet") and no tile or row is a link. Option A (recommended): the cycle tile, the "This week" tile and each category row are links to `/budget/sheet` with no new visible element (focus ring and pointer only); the penalty tile links to the "Faults and penalties" tab, the one place for penalties. Option B: the two drawn links satisfy the rule and nothing else is a link.
- **Q-AD (budget overview):** The "Penalties" tile shows one amount with one status and due date. `GET /api/penalties` returns a list. Which entry with several open penalties, and what with none? Option A (recommended): the `due` entry with the earliest due date; with none, "0 ₫" and no chip. Option B: rules returns the total due and the nearest due date (the web may not add money).
- **Q-AE (budget overview, lead decision proposed):** States the artboard does not draw: whole-screen loading (skeleton) and error (retry) through `ScreenState`; no cycle yet (404 `budget.cycle_not_found`) as the empty state whose action is "Open budget sheet"; no transaction today as one muted line in the list (new key `budget.overview.today.empty`) with the "Spent … today" line kept at 0; the penalties route failing alone shows the tile with a retry line, not the whole-screen error.
- **Q-AF (budget overview, demo seed):** The demo clock is 28/11 09:35 (Home), but the overview shows a lunch at 12:14 "today". Option A (recommended): the seed books the lunch at 12:14 of 28/11 although it is later than the clock (demo data only), so both artboards match. Option B: the lunch moves before 09:35 and parity accepts the other time.
- **Q-AG (budget overview):** "Choose a category" offers all five categories on the canvas, including the `need` ones; the service offers only `variable` categories for unknown spend. Which list? Recommended: the list the service offers (B-20), with the seed making the five canvas categories match it.
- **Q-AH (budget transactions, decided by the lead, see `docs/decisions.md`):** States and kinds the artboard does not draw. (1) Which rows: every transaction of the range in `transactions[]` (both directions, internal transfers and penalty payments included, since the tab is "All transactions") plus the open unknown expenses; recommended. (2) Booked row title: `memo` followed by " · code {code}" when `categoryId` is set (new key `budget.transactions.tx.withCode`, vi "{memo} · mã {code}", en "{memo} · code {code}"); a `cycle_funding` row uses its own key with the funding code; with no category and no code, the memo alone (or a per-`transactionType` key when the memo is empty). (3) Chip for a `reconciliationResult` other than `matched`: the same chip in the late colours with a label per result (new keys `budget.transactions.chip.<result>`, words from the overview's `budget.overview.tx.reconciliation.*` capitalised). (4) An empty range: the summary line stays ("Today: spent 0 ₫ · 0 transactions") and the list holds one muted line (new key `budget.transactions.empty`, vi "Chưa có giao dịch nào trong khoảng này.", en "No transactions in this range."). (5) Sub-line of a row with no category: the time with the `transactionType` key (funding: "Cycle funding, transferred by you"; unknown: "No category yet").
- **Q-AI (budget transactions, decided by the lead, see `docs/decisions.md`):** The artboard writes the funding code "MW-F-C4-CT"; the budget service issues `MW-F-C<seq>-<account>` with the cycle sequence padded to two digits (`transfer-codes.ts`), so cycle 4 reads "MW-F-C04-CT". Recommended: the code the service issues wins (it is what the bank memo must hold) and parity accepts "C04"; the seed uses cycle sequence 4 if the cycle number is to match.
- **L-4 (budget overview, lead decision proposed):** A booked row's title is its `memo` followed by " · " and `budget.overview.tx.withCode` ("transfer with code {code}" / "chuyển khoản có mã {code}") when the transaction was matched by its transfer code (`coded_unplanned`, `planned_transfer`); otherwise the memo alone. The en chip reads "Code AU" with a space (the canvas "CodeAU" is a translation slip of "Mã ").
- **Q-AJ (first-time setup, lead decision proposed):** States the `Onboarding` artboard does not draw. (1) Loading: the section card shows the `ScreenState` loading pattern while progress and settings load. (2) Whole-screen error (progress or settings unreachable): `ScreenState` error with retry inside the section card; header, step buttons and bubble stay. (3) A failed save (language, step, answers) or a refused answer: one `role="alert"` line just above the footer buttons in the muted danger colour (the Q-G pattern of Sign-in), naming the field for a refused or invalid answer; the user stays on the step and the language buttons return to the saved value. (4) While saving, the pressed button is disabled with `aria-busy`. No empty state: the empty step 2 form is the drawn state.
- **L-5 (first-time setup, lead decision proposed):** An `active` account that opens `/onboarding` is sent to `/` (spec 40: never shown again; 60-web acceptance 3). An `onboarding` account that opens any other signed-in path is sent to `/onboarding` (the artboard: required steps "must be done before you can open Home"). The old tour modal over the shell (`ProductTour`, decision MW-010) and the review phase of the old wizard (MW-014) are not on any artboard and are removed; step 1 now records `tour`.
- **L-6 (first-time setup, lead decision proposed):** Until #666 and #667 merge, steps 3 and 4 show the shell with the coming-soon card (L-1 pattern) in the section, and step 5 keeps today's contract signing inside the section so an account can still reach Home. These interim contents are not part of the MW-267 parity gate.
- **Q-AK (first-time setup step 3, Discord; decided 2026-12-17: option A, see `docs/decisions.md`):** A per-user Discord bot works only through interaction webhooks (ADR 0022, Q-0014 point 1 A): the user must paste an Interactions Endpoint URL into the Developer Portal, and the bot cannot message a user who has not run one of its commands. The artboard draws three fields and "I send a test message with a 6-digit code" and no URL. Option A (recommended): after the three fields are accepted, the green status box adds one info row with the URL and the canvas "Copy" button (the step 4 address pattern) and says to run `/link` in Discord, the bot answers with the code and the user types it in the web. Option B: Discord is left out of setup step 3 and only Telegram is offered.
- **Q-AL (first-time setup step 3, camera; decided 2026-12-17: option A, a device without a camera shows an alert telling the user to finish setup on a device that has one, see `docs/decisions.md`):** The camera row is required on the artboard, but Q-0014 point 6 A makes the camera mandatory only at level `full` on a computer. A device with no camera can never finish setup. Option A (recommended, as drawn): required everywhere; a phone grants its front camera. Option B: the row is required only on a device that reports a camera.
- **L-7 (first-time setup step 3, decided 2026-12-17: accepted, except that the camera item is recorded only after a preview frame is analysed on the device, see `docs/decisions.md`):** States and items the artboard does not draw. (1) Do Not Disturb explanation (Q-0014 point 9 K): one muted paragraph in a `soft` info box inside the chat row's form, below the help text, always shown; en "If your phone is on Do Not Disturb or a Focus mode, my wake-up messages may be silenced. Let your bot break through Do Not Disturb in your phone's notification settings."; Continue records `do_not_disturb`. (2) A refused check (bad bot, wrong or expired code, refused key, unknown zone, camera blocked or missing, calendar failure) shows one `role="alert"` line inside that row's form box in the Q-AJ colour. (3) "The item is named" (60-web acceptance 4) is met by the canvas: each open required row keeps its "Required" tag and empty ring, and the pill counts them; no new text. (4) Camera preview (spec 60 section 4): after the grant a muted 16:9 live preview, radius 16 px, inside the row, stopped when the step changes; nothing is uploaded. (5) Time zone "other": the canvas text field gets a `datalist` of `Intl.supportedValuesOf("timeZone")`; when the browser zone is not `Asia/Ho_Chi_Minh`, "Other time zone" is preselected with the browser zone. (6) The artboard's step 3 texts exist only in Vietnamese; the English texts are written by the builder and checked at the gate.
- **Q-AM (first-time setup step 4, bank sender):** The artboard asks for "The bank's sender email address" as free text, copied from an old bank mail. `11-ingest.md` says users only choose senders from the admin map (the DKIM rule), and 60-web rule 4 says a choice is a select. Option A (recommended, as drawn): keep the text field; the server accepts only an address of the admin map for the chosen bank and refuses any other with an alert line naming the field. Option B: a select of the map's senders for the chosen bank (differs from the artboard).
- **Q-AN (first-time setup step 4, other bank):** The select ends with "Other bank (type the name)". A typed bank has no BIN (needed for the VietQR code, `BankAccountSchema.bankBin`) and no sender in the admin map, so its mail can never pass DKIM. Option A (recommended): keep the choice as drawn; the account is refused with an alert line saying to ask the admin to add the bank. Option B: drop the choice (differs from the artboard). Option C: accept the account without QR and without mail reading (needs a contracts ADR, and the step cannot pass anyway).
- **Q-AO (first-time setup step 4, memo pattern; asked as owner question Q-0026 with the consent grant):** The artboard has a field "Transfer memo pattern with code" (for example "MW AU"). No spec, contract or service holds it: transfer codes are issued by budget (`10-budget.md` section 3) and an account code is already asked. Option A: drop the field (differs from the artboard). Option B: store it per account and match it on receipts (new rule, spec and contracts change). Option C: show it read-only with the code budget will issue for that account (`MW-F-C<seq>-<code>`).
- **Q-AP (first-time setup step 4, forwarding confirmed):** Task 3 turns green when the user presses "I entered the code and saved the filter"; nothing proves it until a test mail arrives. Proposal: a self-recorded setup item, like `time_zone`; the test read of task 4 is the hard proof that step 4 needs (B-66).
- **Q-M (settings):** The `Settings` artboard gives the companion one fixed sentence on every section ("Anh thích em gọi anh là gì cũng được, cứ thêm vào đây. Em sẽ dùng xen kẽ cho tự nhiên." / "Call me whatever you like, just add it here. I will mix them so it sounds natural."). The shared companion asks `POST /api/ai/remarks` for a model remark, which will differ from the canvas. Option A: on Settings the bubble shows this sentence from the locale files, as on Sign-in (recommended: it is help text, and Settings has no facts to send). Option B: the bubble shows the remark of `screen: "settings"`.
- **Q-N (settings):** In English the canvas shows "Your wife calls herself: em (on), wife (off)": "em" is an untranslated Vietnamese word, "wife" is the translation of "vợ". The web locale defaults are "I" (on) and "me" (off). Option A: "em" and "wife" as drawn. Option B: "I" (on) and "wife" (off) (recommended: keeps the canvas second term and fixes the missed translation). Option C: keep "I" and "me". The other English defaults follow the canvas: "my wife" (on), "wifey", "dear", "missus" (off).
- **Q-O (settings):** Settings saves every change at once and the canvas draws no failed save. Proposal: the control goes back to the saved value and one line with `role="alert"` appears under the heading of that card in the muted danger colour of the canvas tokens, with a "Try again" text button; the rest of the card stays as drawn. Is that the place?
- **L-9 (budget debts, lead decision proposed):** What the `Budget` artboard does not draw on the debts tab. (1) Order: the service order (open order), closed debts included with their state, as the artboard keeps a closed row with "Written off" or "Settled" and "0 ₫"; the old `/debts` filter that hides closed debts and the payable and receivable split are not used. (2) A picked due date is sent as `dueAt` 23:59:59 of that date in `calendar.time_zone` (as the penalty due date); no date sends `null`. (3) The form has no category field, so `fundingCategoryId` is `null`; a write-off then books to the contingency fund or the first `want` category with room (ADR 0072). (4) No debt at all: the header and "Add debt" stay and the list holds one muted line (new key `budget.debts.empty`, vi "Chưa có khoản nợ nào.", en "No debts yet."). (5) A refused save or close: one `role="alert"` line in the muted danger colour, above "Save debt" in the form or under the row, text per error code (new keys `budget.debts.error.<code>`); the form keeps its values. (6) While a save or close runs, the pressed button is disabled with `aria-busy`. (7) Close has no confirmation step, as drawn. (8) The old page `/debts` redirects to `/budget?tab=debts` and its sub-navigation item is removed, so the debts are edited in one place (60-web rule 1).
- **L-10 (budget history, lead decision, accepted 2026-12-18; point 2 recorded in ADR 0098):** What the `Budget` artboard does not draw on the history tab. (1) Mode in the URL: `/budget?tab=history&mode=cycle|week`, default `cycle`. (2) "Penalties" of a week is the fault-tier penalty of that week from the rules ledger, and of a cycle the sum of its weeks; over-limit deductions are not added (the artboard draws 0 ₫ for cycle 2, which had a 60.000 ₫ over-limit deduction, and 100.000 ₫ for the week with a 150.000 ₫ deduction). (3) "Left over" is budget minus spent and may be negative, shown with "−" in the late colour. (4) Only closed periods are listed; the week in progress is never shown. (5) Empty: no cycle yet gives the overview's empty state ("Open budget sheet"); no closed period gives one muted line in the list (new key `budget.history.empty`) with "Export all" disabled. (6) Without a linked Google account the export buttons are disabled and the help line adds "Connect Google in Calendar connection first" with a link to `/schedule/calendar`; a failed export shows one `role="alert"` line under the help line (as Q-Z). (7) The list loads one page of 100 and asks for the next page when scrolled to the end. (8) The group label "View by" is the `en` text of "Xem theo", which the canvas translation does not cover.
