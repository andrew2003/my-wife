# Web app

Owner: `apps/web`. This file describes what every screen shows and does. The look of every screen is fixed by the design canvas the owner locked on 2026-12-15 (see ADR 0023). Where this file and the canvas disagree on layout or wording, the canvas wins; where they disagree on a rule, `00-final-decisions.md` wins.

## 1. The design canvas is the visual contract

- The locked canvas has one playable artboard that holds the whole site, plus one artboard per screen and the character and skin boards. A private copy with a local runner is kept outside git in `.private-assets/design-board-locked-2026-12-15/`.
- A web screen is done only when it matches its artboard at 1440, 820 and 390 px, in light and dark, in every skin, in Vietnamese and English: same regions, same order, same components, same states, same wording in the locale files.
- Nothing visible is invented. A screen, field, button or state that is not on the canvas and not in this file needs the owner's answer before it is built.
- A change to the canvas after the lock is an owner decision and is recorded in `docs/decisions.md` before any code changes.

## 2. Rules that hold on every screen

1. **One place to edit.** Each kind of data is edited on exactly one screen. Every other screen shows it read-only with a link to that screen.
2. **Lists scroll inside their own area.** A list that can grow has a bounded height and its own scroll bar; the page itself never grows without limit and never scrolls sideways.
3. **Rows are locked by default** on the editing sheets. A row opens with an edit button and closes with a lock button.
4. **Typed inputs.** Times use a time picker, dates a date picker, money a number field formatted as VND, a choice a select. No free text for typed values.
5. **Responsive, not a second design.** One layout adapts to desktop, tablet and phone. There is no separate phone design and no "install on the home screen" prompt.
6. **Two languages everywhere.** The VI/EN switch in the top bar changes the whole site at once and is saved to the profile. No inline text.
7. **Skin and light or dark mode** apply to the whole site at once. The dark switch is in the top bar only.
8. **Every screen has loading, empty and error states**, drawn with the canvas components.
9. **Checks before saving.** A sheet lists every problem with a link to the field, and cannot be signed while a problem remains.

## 3. Navigation

Top bar: Home, Schedule, Budget, Routines, Messages, To do, Settings; then the VI/EN switch, the dark switch and the account menu. The companion character with her speech bubble sits beside the content on every main screen.

| Screen | Route | Edits | Sub-screens |
| --- | --- | --- | --- |
| Sign-in | `/login` | nothing | none |
| First-time setup | `/onboarding` | the first values of everything below | five steps |
| Home | `/` | nothing | none |
| Schedule | `/schedule` | finish early, ask for leave | Timetable sheet, Calendar connection, Focus session |
| Budget | `/budget` | assigning unknown transactions, fault answers, debts | Budget sheet |
| Routines | `/routines` | routines and their levels | none |
| Messages | `/inbox` | chat | none |
| To do | `/todo` | resolves items in place or links to the owning screen | none |
| Settings | `/settings` | look, forms of address, expressions, own commands, time zone, quiet hours, API key, memory, connections | none |

## 4. Sign-in and first-time setup

Sign-in has one method: Google, with a Gmail address on the admin's allowlist (`40-identity-onboarding.md`). The screen has one button and nothing else.

First-time setup appears only on the first sign-in and never again. Each item is marked required or optional. The user cannot finish while a required item is incomplete.

| Step | Content | Required |
| --- | --- | --- |
| 1. Language and tour | Choose `vi` or `en` (Vietnamese is preselected); a tour of the seven tabs | skippable; a language is always set |
| 2. Schedule and budget | One merged form: wake and sleep times, work or study start and end, best focus from and to; budget per cycle, weeks per cycle, fixed costs (free text), bank in use | optional, defaults apply |
| 3. Connections | The user's own chat bot (Telegram: bot token and bot username; Discord: bot token, application id and public key) proven by a six-digit code; the LLM API key proven by a test call; time zone; camera permission proven by a preview. Google or Apple Calendar | bot, key, time zone and camera yes; calendar optional |
| 4. Bank mail | The user commits that receipts arrive at the sign-in Gmail; at least one `penalty_savings` account (the default kind of the first account) and one `spending` account, each with bank, account number, holder name, account code and bank-mail settings; the Gmail forwarding guide; one test transaction the bot must read | yes |
| 5. Commitment | Review and sign the commitment contract | yes |

Everything entered here is saved once and reused: the accounts appear in the budget sheet, the time zone, bot and key in Settings. Nothing is asked twice.

The setup screens always use the navy sign-in look.

Step 2 (Q-0025): meal times, repeating activities and a savings goal are not asked; the defaults apply. The fixed-costs text is stored and shown as a note on the budget sheet. The bank prefills the bank of the first account in step 4. Going back to step 2 saves the edits as settings; a budget sheet and timetable already generated do not change.

## 5. Home

Read-only. A wheel timeline of today centred on the current time, a start-focus button for the next monitored block, the "To do" card with the open items, and the budget cycle card (week N of M, spent and remaining).

## 6. Schedule

Tabs: today, week, calendar (solar and lunar), weekly review. A block opens its details with "Finished early" and "Ask for leave" (with a reason). The tab only shows the timetable.

- **Timetable sheet** is the only place to set up days and weeks: one row per block (start, end, name, type, monitored or not, repeat days), locked rows, overlap and completeness checks, a week tab that only marks days off, export to Google Sheets. Tightening applies at once; loosening a monitored block applies from next week.
- **Calendar connection:** Google and Apple, each with "sync now", one shared choice of what to sync, the automatic sync interval, and the reconciliation table that proves the web, Google and Apple hold the same events (`41-sync.md`).
- **Focus session:** a pomodoro timer on the server clock, pause, resume, finish, leave; the camera status (analysis on the device); the urgent prompt that asks for a reason with its countdown; the session log.

## 7. Budget

The Budget tab is a summary. Tabs: overview (read-only), transactions (by day, week or cycle), unusual transactions (assign, confirm a new mail template, balance mismatch), faults and penalties, debts (receivable and payable), history (past weeks and cycles, export to Google Sheets).

- **Budget sheet** is the only place to edit the plan. Sections: cycle and weeks (cycle total; week limits split evenly or entered by hand, capped by the cycle total, and adding up to the cycle total), categories (one amount for the whole cycle, priority, kind, managing account, transfer code), bank accounts (cards with their bank-mail settings and test state), rewards and penalties (tiers, weekly cap, deduction order, reward, unlock condition of the penalty savings fund; locked for a signed cycle), the transfer list with VietQR codes, the checks box, and signing the commitment for the next cycle.
- **Faults and penalties** is the only place for faults: summary tiles, one card per fault with its state, one form for the reason and the evidence, the weekly penalties list, the over-limit list and the evidence catalogue (`12-rules.md`).

## 8. Routines

One card per routine with the four levels. A routine at `commit` has its check-in method, grace period and fault weight. Raising a level applies at once and asks for confirmation when it reaches `commit`. Lowering from `commit` is shown as a pending change with "cancel change" and is applied by the system at the start of next week. A summary card links to faults and penalties.

## 9. Messages

The chat with the bot: filters, quick replies, stickers from the active expression set, and autocomplete for `/` commands. The same conversation continues on Telegram or Discord.

## 10. To do

A list of open action items computed from the current state (`31-notify.md`). An item disappears when it is resolved; there is no read or unread state and no informational item.

## 11. Settings

Sections: look and forms of address; expression per state (a list); chat commands (system defaults are read-only and always on; the user's own commands are created, edited, switched and deleted through a two-step form that explains the three kinds: prompt template, mood, shortcut); time zone and quiet hours; the commitment (read-only, each part links to the screen that edits it); model and key (API key only; the model is changed with the `/model` chat command); memory (the ninth section, `/settings?section=memory`: the confirmed facts the bot remembers, newest first, each on a locked row with its source and date; the user edits or deletes a fact there, and adds one only with the `/remember` chat command); chat channel, bank mail and calendars; privacy (what the camera does, what is kept and for how long).

Settings has no "download my data" and no "delete my account".

## 12. Data for every screen

`apps/web` keeps one table per screen in `docs/web-data-map.md`: every value shown, the gateway route it comes from and the `packages/contracts` schema of that route. A value with no route is a backend gap and is fixed before the screen is built. The sample data shown on the canvas is the seed of `pnpm demo:reset` and of the end-to-end tests, so a screen can be compared with its artboard value by value. The real account number used as sample data on the canvas is replaced by a made-up one in the repository.

## 13. Acceptance

1. Given any screen at 1440, 820 or 390 px, Then no element overflows the page sideways and every growing list scrolls inside its own area.
2. Given the user switches to English on any screen, Then no Vietnamese text remains on any screen except the language name itself.
3. Given a second sign-in, Then first-time setup does not appear.
4. Given a required setup item is incomplete, Then the step cannot be finished and the item is named.
5. Given the budget overview, Then it has no editable field and each figure links to the budget sheet.
6. Given a screen and its artboard with the demo data, Then the automated parity check finds the same regions, headings, buttons and values.
7. Given every route the web calls, Then the route exists at the gateway and its response validates against its contract schema.
