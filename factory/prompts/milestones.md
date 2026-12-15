# Milestones

Scope: build everything the spec describes, except the items marked "after the demo" and Zalo. The order below removes nothing; it only makes something runnable exist early.

Four demo scenarios are the yardstick throughout:

1. **Onboarding:** sign in, product tour (with a Skip button), setup questions, a generated sample schedule and sample budget, signing the commitment contract.
2. **Money:** open a budget cycle, fund it by QR transfer and receipt, a spend with a transfer code, an unknown spend, an international card payment, overspending, a suspended penalty, paying the penalty.
3. **Time:** daily checklist, per-second countdown, camera focus monitoring, urgent message and reason, fault points, weekly review.
4. **Routines:** bedtime reminder, wake-up photo with a random challenge, confirmation recorded for both sides.

## M0 — Spec audit and scaffolding

Sequential, in this order:

1. `spec-auditor` audits everything in `docs/spec/` and `docs/source/`. Output: a list of contradictions and gaps. Where a safe option exists, `po` decides and logs it. Anything that falls under the six ask-the-owner cases is merged into **one** question file with `blocking: milestone`.
2. `architect` writes the domain specs **in English** from the Vietnamese source: `docs/spec/10-budget.md`, `11-ingest.md`, `12-rules.md`, `20-schedule.md`, `21-monitor.md`, `22-routines.md`, `30-ai.md`, `31-notify.md`, `40-identity-onboarding.md`, `41-sync.md`, `50-admin.md`. Use the glossary in file `00`. File `00` wins on any conflict; `docs/source/` is archived reference material.
3. `architect` writes ADRs for the agreed architecture decisions (`docs/adr/`) and `packages/contracts`: zod schemas for every API, event and enum.
4. `builder-service` builds the skeleton:
   - pnpm + Turborepo monorepo: `apps/web`, `services/<name>`, `packages/contracts`, `packages/config`, `infra/`.
   - A service template (Fastify, health check, JSON logs with a trace ID, NATS connection, Drizzle, tests) and a command that generates a service from it.
   - Ten empty services: gateway, identity, budget, ingest, schedule, monitor, rules, ai, notify, sync.
   - Docker Compose: PostgreSQL with pgvector, Redis, NATS JetStream, the services, the web app, with the memory limits from the resource budget in `CLAUDE.md`.
   - `apps/dev-runner`: one Node process that mounts all ten services for development and end-to-end tests.
   - Resource limits configured in the repository: Turborepo concurrency 2, Vitest `maxWorkers: 2`, incremental `tsc` with project references, a 2 GB Node heap cap in build and test scripts.
   - Sign-in according to `LOGIN_METHOD`, invitation-only sign-up.
   - Internationalization with `vi` and `en` locale files; `UI_LANGUAGE` is the default locale.
5. `builder-service` builds the test tooling: a time simulator (fast-forward weeks and cycles), seed data, emulated Telegram and Discord servers, and a command that injects sample emails into the ingest webhook.
6. `qa` sets up the Playwright suite (Chromium only, headless, `workers: 1`, production build of the web app, CPU delegate for camera analysis) with a fake camera that plays a sample video, and one smoke test that goes through the web app, the gateway, one service and the database.
7. `builder-service` sets up GitHub and the Git conventions:
   - Create the repository if allowed, CI (lint, typecheck, tests, contract checks, build), branch protection for `main`, PR and issue templates, labels, Dependabot, secret scanning.
   - Enforce Conventional Commits: commitlint with the conventional config, a `commit-msg` hook (husky or lefthook), a CI job that lints every commit of a PR, and a CI job that lints the PR title.
   - Squash merge only, linear history, release-please for versions and `CHANGELOG.md`.
   - `CONTRIBUTING.md`, `README.md`, `.editorconfig`, ESLint and Prettier configuration, and a `LICENSE` placeholder to be confirmed by the owner.
8. `architect` installs factory hooks and skills under `.claude/` (not in `.claude/agents/`, which is generated): run typecheck and tests for the changed package; block edits to `packages/contracts` and `.env` files outside an issue that allows them; block deleting or skipping tests.
9. `architect` generates `factory/backlog.json` for **all** of M1–M4 (and creates the GitHub issues when `GITHUB_MODE=full`). Each entry:

```json
{
  "id": "MW-042",
  "title": "Record a coded transfer in the matching budget category",
  "milestone": "M1",
  "agent": "builder-core",
  "service": "budget",
  "risk": "high",
  "deps": ["MW-017"],
  "spec": "docs/spec/10-budget.md#reconciliation",
  "acceptance": ["Given ... When ... Then ..."],
  "status": "todo",
  "issue": 57,
  "pr": null
}
```

`status` is one of: `todo`, `doing`, `review`, `done`, `blocked`. Each issue fits in one small PR and cuts from the UI to the database for one visible behavior.

**M0 is done when:** CI is green, `docker compose up` runs everything within the memory limits, the dev runner starts all services in one process, the smoke test is green, commit and PR title lint are enforced, and `backlog.json` covers M1–M4.

## M1 — Walking skeleton of the four scenarios (first demo)

Each scenario runs end to end along the happy path; error handling and edge cases come later. Includes both Telegram and Discord at basic send-and-receive level, and the AI service with one provider and minimal persona and memory.

**M1 is done when:** the four scenarios are green on `main` with simulated time, and one command rebuilds the demo state.

## M2 — Money, complete

The eight-step unknown-receipt pipeline, self-learning receipt templates with promotion and demotion, every transaction type in the spec (international card, internal transfer, refund, cash withdrawal, bank fees), debts, shared group expenses and income, weekly balance reconciliation, exceptions and the contingency fund, end-of-cycle surplus split, overspending penalty, trial mode with suspended penalties, penalty savings, transfer QR codes, weekly menu and shopping list, a Google Sheet per cycle, inbound mail through Cloudflare Email Routing with DKIM verification.

**M2 is done when:** the extended money scenario (including failure branches and appeals) is green, and the table-driven tests for every money rule are green.

## M3 — Time and monitoring, complete

Weekly schedule with templates, recurrence on the solar and lunar calendars, carry-over rules, sub-tasks, pomodoro, picture-in-picture window, end-of-task sound, web push, the solar and lunar calendar tab, Google Calendar sync, in-browser camera monitoring, heartbeat, escalating urgent messages, reasons with quotas, the fault ledger and penalty thresholds, waivers, appeals, offline tasks, weekly review with scheduling suggestions, tapering supervision.

**M3 is done when:** the extended time scenario is green on Chrome, and the automated test shows the countdown stays correct to the second while the tab is hidden.

## M4 — Routines, AI, onboarding, admin, deployment (full demo)

Routines with four levels, the sleep and wake flow, the wake-up photo with a challenge and AI grading, bring-your-own-key with several providers, model switching with a handover test and fallback, structured memory and summaries, persona strictness, quick capture in chat, morning and evening digests, quiet hours, the in-app inbox, complete onboarding (tour, preview account, setup checklist with real checks, template sets), the per-cycle commitment contract and the loosening lock, a simple reward mechanism, the admin page, degraded mode when the LLM fails, personal data export and deletion, and deployment of the demo through Cloudflare Tunnel according to `DEPLOY_TARGET`.

**M4 is done when:** all four extended scenarios are green, the demo runs at a real address (if the intake form is complete), and a step-by-step acceptance guide exists.

## M5 — Approved UI redesign, skins, sheets, two-way sync, chat commands (owner brief, final on 2026-11-28)

The owner did not accept M4 because the web app looked unfinished, then worked through a design concept and approved it on 2026-11-28. This section is the consolidated, final brief. It replaces every earlier version of this section, and where it differs from `docs/adr/0014-…`, `docs/design/m5-design-plan.md` or PR #495, this section wins: revise the plan and the ADR to match it before merging them. M4 and M5 are accepted together at the end of M5.

**Plan first, then code.** `spec-auditor` audits this section against `docs/spec` and the product principles; `architect` and `builder-web` update the ADR and the design plan (tokens, theming mechanism, component list, private-art loading, memory cost); `po` checks the plan against this brief; `reviewer` challenges it; only then does `architect` generate the M5 backlog with acceptance criteria and dependencies. Suggested order: locale bugs and gateway wiring, design system and skins, screens, sheets and sync, chat commands, hygiene.

**Design reference (read it, do not guess).** The approved board is saved on this machine in `/home/andrew/workspace/my-wife/.private-assets/design-board/` (one `.dc.html` file per frame, plain HTML with inline styles; `canvas.json` lists the frames and their titles). It is the visual source of truth for layout, spacing, radii, colors, copy tone and motion: `Dashboard`, `Phone`, `Schedule`, `Budget`, `Routines`, `Inbox`, `Settings`, `Commands`, `Focus`, `Sheet`, `ExprPicker`, `Expressions`, `Logo`, `Voice`, `TopBar`, `Companion`, plus the skin and theme wrappers. It is a static mock-up: rebuild it as real Next.js components with locale files, never copy its hard-coded text into components. The folder is private and ignored by git; never commit it.

The owner also edited `factory/config.env`, `factory/factory.mjs`, `factory/prompts/lead.md` and this file in the main checkout; leave those edits in place.

### 1. Locale bugs (fix first, with tests)

Reproduced on `main`: after choosing English the navigation is English but the page body stays Vietnamese.

- `app/page.tsx`, `app/manifest.ts` and the root `metadata` use `defaultLocale(process.env.UI_LANGUAGE)` instead of the request locale.
- `app/locale/route.ts` always redirects to `/`; return to the page the user was on (same-origin relative path only).
- `components/locale-switch.tsx` shows the target language, which reads as the current state. Replace it with the segmented `VI | EN` control of the board, the active one highlighted.
- Prerendering must not freeze a locale: every page and client component takes the request locale. Remove every remaining `UI_LANGUAGE` read in `apps/web` except the default fallback.
- An end-to-end test signs in, switches to English, visits every screen and asserts `html[lang="en"]` and no `vi` catalog string in the visible text; then the same for Vietnamese.

### 2. Character art: private, used as provided

- **The art is private (overrides anything else).** The repository is public. Never commit, push, attach to an issue or PR, or upload anywhere the source images, cut-outs, faces, stickers or logos that show the character, and never add-then-remove them in git history. Sources stay in `docs/image/` and derived files in `.private-assets/` (both ignored through `.git/info/exclude`; an M5 PR may add the same rules to `.gitignore`).
- The web app reads the art from a directory given by an environment variable (for example `MASCOT_ART_DIR`), serves it only to signed-in users (never from a public static path), and falls back to a non-character theme when the directory is missing (CI, fresh clones): gradient background, a simple original wave or whale-tail motif in SVG, initials for avatars. Tests and CI pass without the private art and one test checks the fallback. Anything committed (favicon, PWA icons in the repository, empty-state art) must be original non-character artwork; the character versions are loaded from the private directory at run time.
- **Never redraw or restyle the character.** Use the approved files in `/home/andrew/workspace/my-wife/.private-assets/art/v3/` and `v4/` as they are (cut out with BiRefNet, small faces upscaled with Real-ESRGAN anime, metadata stripped). The owner rejected drawn-on effects (a purple-face anger effect and a chibi laugh face): do not add any.
- The character is a mascot only: **its name never appears in the UI, locale files, alt text or public docs.** Use "My Wife" and the address terms of section 6.
- Credit on an in-app credits screen and in the private art notes: based on the original character Mingyue by 上山无星 and the maid derivative by ZipZipPipe, CC BY-NC-SA 4.0. The owner uses it privately and non-commercially, for himself, friends and family. Do not use the DeepSeek name or logo anywhere; the word printed on the outfit ribbons of the silver-hair art is accepted as part of the provided art.

### 3. Design system, skins and dark mode

- Style: sticky translucent top bar with blur and a thin border, pill buttons and chips, cards with 22 to 28 px radius, soft shadows, generous whitespace, short soft motion. Reference for the feel: https://toey.app/ielts (style only).
- Brand colors: navy `#16204A`, royal `#2F5BB7`, ocean `#6FB6E8`, gold `#C9A45C`, and **white `#FFFFFF` and black `#0B0B10` as first-class colors**. Status colors and all light and dark tokens are in the board files (`--mw-*` custom properties in `Schedule.dc.html` and the token tables in `Dashboard.dc.html`). All text and controls meet WCAG AA in every skin and mode.
- Typography: Be Vietnam Pro for the UI and Playfair Display for titles, self-hosted through `next/font/local` (no runtime font CDN).
- **Skins** (user setting `appearance.skin`, default `navy`): `navy` (navy dress, `v3/dress-full`), `hanfu` (`v3/hanfu-full`), `silver` (silver hair, white dress, `v4/silver-full`), `street` (silver hair, street outfit, `v4/street-full`; black and white primary with accent `#2F54EB`). Silver and street are one character with two outfits. Each skin has a light and a dark art variant (`-dark`) and its own accent palette: light / dark primary navy `#16204A` / `#6FB6E8`, hanfu `#27407F` / `#9CC3F0`, silver `#3443B8` / `#A3ADFF`, street `#0B0B10` / `#FFFFFF`.
- **Dark mode:** light, dark and system; the choice persists in a cookie so the server renders the right theme with no flash; every screen is designed for both, not inverted automatically.
- **One global setting.** Skin and mode apply to every screen at once (top bar, companion panel, all tabs, sheets) through shared design tokens on the root, never per screen.
- Responsive from 360 px to 1440 px and wider, no horizontal page scroll, touch targets of at least 44 px, visible keyboard focus. Motion uses transform and opacity only and stops under `prefers-reduced-motion`.
- App logo and PWA icons at run time: `v4/logo-512`, `logo-192`, `logo-maskable-512`, `logo-white-512` (the whole chibi, centred). The wordmark is "My Wife" alone, no tagline.

### 4. Expressions

- Three sets, each with exactly the same seven expressions under the same keys: `greet`, `joy`, `love`, `surprise`, `ask`, `sulk`, `sleep`.
  - Chibi (default for the whole system and every skin): `v3/chibi-front`, `chibi-cheer`, `chibi-plush`, `chibi-surprise`, `chibi-question`, `chibi-pillow`, `chibi-sleep`.
  - Blue-hair faces: `v4/exp-happy`, `exp-greet` (joy), `exp-blush`, `exp-surprised`, `exp-pout` (ask), `exp-angry` (sulk), `exp-sleep`.
  - Silver-hair faces: `v4/silver-calm`, `street-laugh`, `street-hug`, `silver-surprised`, `silver-think`, `street-think`, `street-sleep`.
- Small images (message avatars, reactions, empty and error states) use the active set; faces are shown as rounded squares, chibis uncropped.
- User setting (board frame `ExprPicker`): the user picks the set and, for each state (greeting, task done, praised, news, needs an answer, fault or penalty, bedtime), which of the seven expressions is shown. The keys are shared, so switching sets keeps the mapping. New images added to the private art folder can be offered as extra choices later.

### 5. Screens

- **Dashboard** (`Dashboard.dc.html`, `Phone.dc.html`): the character is the visual centre, fully opaque (not a faint watermark): three columns on desktop (cards, character, cards), a centred hero on phones. Navigation is a pill bar in the top bar on desktop and a bottom tab bar on phones.
  - Lively character: slow float, slight sway and breathing, pulsing halo, soft ground shadow, rising bubbles; she hops when a task is ticked.
  - Speech bubble by her face with a tail: typing dots first, then the line (written by the LLM, section 6); the reaction sticker pops at the bubble corner.
  - Checklist rows are large rounded buttons with a round check, title, time and a status chip (done, upcoming, not done). Ticking plays a check pop with a small sparkle burst, strikes the title and advances the progress bar; a late task has a gently wobbling chip. Every state change gets a reaction (done, all done, unticked or missed), announced with `role="status"`.
  - Messages card: each of her messages carries a sticker that matches its content; quick-reply chips.
- **Lịch trình**: tabs today, week, solar and lunar calendar, weekly review; week strip; timeline with done, late, current and upcoming blocks; **a details button on every block** (time, repeat, monitoring, sync status per calendar, edit, open in calendar); running-block card with countdown; fault points; calendar sync chips; "open timetable sheet" button.
- **Phiên tập trung** (`Focus.dc.html`, opened from "Bắt đầu phiên tập trung"): session card with Pomodoro progress, distraction and fault counts; a large countdown ring on the server clock; pause, finish early, leave with a reason; always-on-top window, end sound, full screen; the on-device camera panel with presence status and the privacy note (video never leaves the device, nothing is stored); the urgent prompt asking for a reason with its answer deadline.
- **Ngân sách**: cycle, week and penalty summary; categories with need or want tag, transfer code and progress; transactions with the unknown spend asking for a category; "open budget sheet" button. **No "top up" wording anywhere:** money is never paid into the app. Funding a cycle is the user moving their own money between their own bank accounts (the transfer list with prefilled QR codes from `10-budget.md`); the app only reads the receipt. Say "transfer list" and "verified by receipt".
- **Thói quen**: wake photo challenge banner; one card per routine with the four-level control, a note and a week strip.
- **Tin nhắn** (the tab is called "Tin nhắn" / "Messages"): filters; chat thread with a sticker on each of her messages; inline answer chips; sticker button, input, send; command autocomplete (section 8).
- **Cài đặt**: appearance (skins, mode), address terms (section 6), expression mapping, chat commands, plus the existing settings sections. Every screen except the dashboard and the focus session uses the shared top bar and a companion panel on the right (speech bubble with an LLM-written remark for that screen, the character fully visible).
- Loading uses skeletons, not "Loading…" text; empty and error states are friendly, with a sticker and a retry action.

### 6. Voice and address terms

- The assistant speaks as the user's wife. Three user-editable lists per locale, each entry can be added, edited, removed, switched on or off, and custom text is allowed. Do not mix the directions.
  - `persona.address_user`, how she addresses the user: vi "anh yêu", "chồng yêu", "anh ơi" (also offered: "ông xã", "mình ơi"); en "honey", "darling", "my love" (also "hubby", "sweetheart").
  - `persona.self_reference`, how she refers to herself: vi "em" (also "vợ"); English uses "I".
  - `persona.wife_label`, how the user addresses her, used in UI labels: vi "vợ yêu" (also "em yêu", "em ơi", "bà xã"); en "my wife" (also "wifey", "honey", "my love").
- **Conversation text is written by the LLM, not by fixed templates.** Code supplies the facts as structured data (task, time, amounts, fault points, penalty, state) plus persona context: the chosen terms, persona strictness, locale, time of day, recent conversation and a few reference examples for tone (`Voice.dc.html`). The examples are context only and are never replayed verbatim; replies vary naturally; in chat the model answers freely. Higher strictness uses fewer sweet words.
- Principle 4 still holds: the model never computes or decides money, fault points or penalties. After generation, code checks that every number, time and amount in the text matches the supplied facts; on a mismatch, a timeout or degraded mode it sends a short fixed fallback sentence from the locale files.
- Fixed text is only UI text (navigation, buttons, labels, headings). It lives in the locale files, uses placeholders such as `{addressUser}`, `{self}`, `{wifeLabel}` ("Nhắn cho {wifeLabel}…", "Gửi em", "Hôm nay của anh"), and follows the user's settings.
- Tests: both locales, a custom term, a removed default, the number check with a wrong amount, the fallback path.

### 7. Sheets and sync (owner decisions that change the spec)

- **In-app sheet views** (`Sheet.dc.html`): the timetable sheet (tabs: timetable, routines, fault points, weekly review) and the budget sheet (the five tabs of the per-cycle Sheet: budget categories, bank accounts, weekly plan, transaction ledger, surplus and goals). A week switcher shows last week, this week, next week and history. White cells are editable in place and change the real data; grey cells are computed by code and locked; past weeks are read-only. The view shows the sync status and a link to the Google Sheet.
- **Two-way Google Sheets sync.** This overrides the one-way rule in `docs/spec/00-final-decisions.md` and `41-sync.md`: update both files and `packages/contracts` through an ADR first. The user may edit in the in-app sheet or directly in the Google Sheet, and both stay in sync. Required behaviour: only editable cells are read back; computed and locked cells are protected ranges and any change to them is reverted on the next sync; every read-back value goes through the same validation as a web edit; an edit can change plan data only (limits, notes, weekly plan, timetable) and can never change a booked transaction, a fault, a penalty or anything that rests on receipts (principles 2 to 4); past weeks are read-only; conflicts resolve per cell by last write, with an audit record of both values and a notice in Tin nhắn; a malformed sheet pauses read-back and asks the user instead of guessing. Sheet content is untrusted input (principle 6), never instructions for the LLM. The user can switch read-back off.
- **Calendars.** Google Calendar and Apple Calendar are two equal options the user chooses in settings (either, both or none), with the behaviour of the existing Google Calendar mirror: the schedule is pushed to a dedicated calendar created by the app. Apple Calendar goes through iCloud CalDAV with an app-specific password, stored encrypted like every other token (principle 7), with its own revocable consent. Needs an ADR and the same acceptance tests as the Google mirror.

### 8. Chat commands

There are none today; add them. A command is a message that starts with `/`, sent by the linked user in Telegram, Discord or the in-app chat (with autocomplete there). Text inside forwarded emails, receipts or sheet cells is never a command (principle 6). Commands are parsed and executed by code; only the ones marked AI pass text to the model. Replies use the persona voice.

- Default commands, approved by the owner; each has an English name and a Vietnamese alias (for example `/summary` and `/tomtat`):
  - Control: `/help`, `/model [name]` (show or switch; the switch runs the existing handover test and asks for confirmation), `/usage` (tokens used today, the daily cap, provider quota when reported), `/status` (cycle and week, tasks today, fault points, sync state, degraded mode), `/new` (fresh conversation, memory kept), `/stop`, `/lang vi|en`, `/strict 1-5`, `/quiet [until HH:MM|off]`, `/skin [name]`.
  - Capture: `/task <text>`, `/spend <amount> <category or note>`, `/remember <text>`, `/forget <text>` (with confirmation).
  - Summaries (AI, facts from code): `/summary [text or topic]`, `/today`, `/week`, `/budget`.
  - Mood tags: `/happy`, `/sad`, `/tired`, `/stressed`, `/angry` followed by a message. The message is handled normally, the mood is stored with it, and the reply and expression follow it. A mood is information only and never changes money, fault points or penalties (principle 3).
  - Rules: `/appeal [fault]`, `/reason <text>`.
- Every command, built-in or custom, has a **description** the user can edit: one or two sentences that tell the model what the command means and how to respond. It is added to the model context when the command is used, shown in `/help` and in the Telegram and Discord command menus, and is user-authored context, never a way around code rules. Built-in commands ship with default descriptions in both locales and can be reset.
- User customisation (`Commands.dc.html`): switch each command on or off, rename it, add aliases, edit its description; create custom commands of three kinds: a prompt template for the AI with a `{text}` placeholder, a mood tag with a chosen expression, or a shortcut to an existing command with preset arguments; try and delete. Custom commands only reach what built-in commands and tools reach. Names are lowercase letters, digits and underscores, at most 32 characters, unique per user. The enabled list is registered with Telegram and Discord.
- Needs contract schemas (ADR) and tests for parsing, aliases, a disabled command, a custom prompt command, a mood tag, descriptions reaching the model context, the untrusted-text rule and both locales.

### 9. Make the manual demo show real data

Signed in through `/demo-login`, the gateway returns 404 for `/api/budget/overview`, `/api/budget/funding`, `/api/weeks/current`, `/api/notify/inbox`, `/api/faults` and `/api/keys`, so most data screens show empty or error states although `pnpm demo:reset` creates a running cycle, ten schedule blocks and two routines. Route them, and add an end-to-end test that signs in through the demo login, visits every screen and fails on any 4xx or 5xx API response or any error alert. Fix the known M4 gaps that block a by-hand walk-through (`rules` consuming `incident.*`, the dev runner forwarding `cycle.opened` and `fault.detected`, demo state persistence, issue #273).

### 10. Repository hygiene

The public repository should read as a normal, carefully run project.

- Keep the standard Claude Code attribution trailer and PR footer (owner decision). Do not mention the factory, cycles, the lead or agent role names (`builder-*`, `reviewer`, `po`, `scribe`, `architect`, `spec-auditor`) in commits, PRs, issues or docs.
- Commit messages: Conventional Commits, a short natural subject, a body only when it explains why. No bullet dumps, no internal ids like `MW-123` (use `Refs: #123`).
- PR descriptions: a few short lines for what, why and how to verify, plus the issue link. Issues: concise, with acceptance criteria.
- Code comments only where they explain intent the code cannot.
- Docs: rewrite `docs/decisions.md` as a neutral decision log (date, topic, decision, reason) and remove agent or factory wording from `README.md`, `CONTRIBUTING.md` and `docs/`. Keep `CLAUDE.md`, `FACTORY.md`, `HUONG-DAN.vi.md`, `.claude/` and `factory/` as they are during M5.
- Enable "Automatically delete head branches" and delete remote branches whose PR is merged or closed. Never rewrite or force-push history on `main`.

### 11. Quality and performance of the logic (owner request, 2026-11-28)

While building M5, leave the backend and frontend logic in the best shape the scope allows, without changing agreed behaviour:

- Backend: no N+1 queries (batch or join), indexes for the queries the new read routes use, pagination on every list, idempotent event handlers, timeouts and bounded retries on every outbound call (LLM, Google, CalDAV, chat channels), one place per rule (no duplicated money or penalty logic), input validated at the edge with the contract schemas, errors that say what failed.
- Frontend: server components by default and client components only where there is interaction; data fetched once per screen and shared, not per widget; skeletons instead of layout shift; images sized and lazy-loaded (the art is large: serve the right size per viewport); animation on transform and opacity only; no new heavy dependency without a line in the ADR about its size and memory cost; the dashboard stays responsive on a mid-range phone.
- Tests stay first: every optimisation keeps the existing suites green, and anything measured (query count, bundle size, a slow route) gets a regression check where that is cheap. Respect the resource budget in CLAUDE.md.

**M5 is done when:** the locale tests, the all-screens test, the fallback-art test and the new sync and command tests are green; every screen follows the approved board in all four skins, light and dark, Vietnamese and English, at phone and desktop widths; the M1 to M4 scenario suites are still green; the agents themselves walked through the manual part of `docs/acceptance-guide.md` on a fresh demo with the private art directory configured; and the handoff contains screenshots (saved locally under `factory/handoff/M5-screens/`, never committed) of the dashboard, each tab, the focus session, a sheet and the command settings, at phone and desktop width, light and dark, in both languages, and at least one screenshot per skin. Then ask the owner for the final acceptance of M4 and M5 together.

## After the demo (not part of the milestones above)

Accountability partner, camera spoofing countermeasures, importing existing Google Calendar events as busy blocks, bill and subscription reminders, the "bad day" button, cycle report, voice messages, Zalo.

## M6 — Rebuild the web to the locked design canvas, with the spec changes it brought (owner brief, 2026-12-15)

**Why M6 exists.** The owner reviewed M5 and rejected the web UI: it does not look like the approved design, and the gaps in the design were filled by invention. M5 passed its tests because no gate compared a screen with its design. The owner then completed the design canvas screen by screen and **locked it on 2026-12-15**. M6 rebuilds the web to that canvas and builds the backend changes the decisions require. Read `docs/spec/00-final-decisions.md` (section "Design lock of 2026-12-15"), `docs/spec/60-web.md`, ADR 0022 and ADR 0023 before anything else.

**Hard rules of M6 (they override habits from M1 to M5):**

1. The locked canvas is the visual contract. Private copy and runner: `.private-assets/design-board-locked-2026-12-15/` (read its `README.md`); reference screenshots: `.private-assets/design-reference/`. Never commit, upload or paste any of it.
2. One screen per web issue. Each web issue goes: `lead-fe` prepares it, backend gaps merge first, `builder-web` builds, `reviewer` reviews, `lead-fe` gates on visual parity. No web PR merges without `PARITY PASS`.
3. Invent nothing visible. Anything the canvas and `60-web.md` do not show is a question to the owner. Screens that exist in the product but not on the canvas (admin, memory editor, usage page, wishlist, menu, special modes, tapering proposal) are **not** redesigned by guesswork: `lead-fe` lists them in one `blocking: issue` question in the first M6 cycle, with a recommendation per screen (keep and restyle with canvas components, hide, or remove), and work on them waits for the answer. Everything else continues meanwhile.
4. The four API-sync rules: (a) `docs/web-data-map.md` maps every displayed value to a gateway route and a contract schema, owned by `lead-fe`, and a backend gap is fixed before the web issue starts; (b) one sample data source: the data shown on the canvas is the seed of `pnpm demo:reset` and of the end-to-end tests (with a made-up bank account, never the real one on the canvas); (c) the web uses contract types only; (d) an automated test proves every route the web calls exists at the gateway and validates against its schema.
5. Contract changes need an ADR in the same PR, as always. ADR 0022 and ADR 0023 already cover the changes named in them.
6. Tests first, as always. Never delete, skip or weaken a test to get green. A test that asserts superseded behaviour (invitations, magic links, the appeal window, export and deletion, per-week category amounts, the shared bot) is **replaced** by tests of the new behaviour in the same PR, and the PR says which rule changed and where the spec says so; `architect` confirms each replaced test.

### 1. Spec audit and backlog (first cycle)

- `spec-auditor` audits the changed specs (`00`, `01`, `02`, `10`, `12`, `21`, `22`, `30`, `31`, `40`, `41`, `50`, `60`) against each other and against the code, and lists every place where code, contracts, locale files, tests or docs still follow a superseded rule.
- `architect` turns the audit and this brief into the M6 backlog: backend issues first, then one web issue per screen in the order of section 3, each with Given / When / Then criteria copied from the specs. Issues are small; no issue covers two screens or two services.
- The 2026-12-15 rows of `docs/decisions.md` that filled gaps in the specs were confirmed by the owner on 2026-12-15; treat them as decided.

### 2. Backend changes (before the screens that need them)

- **identity:** Google sign-in only with the admin allowlist; remove invitations and magic links; account states `allowed`, `onboarding`, `active`, `suspended`; setup progress with required and optional items and server-side completion checks; required consents; remove export and deletion; time-zone change behaviour (clock times stay, running week keeps its closing instant, re-sync).
- **notify:** per-user bots by webhook (ADR 0022) with the six-digit link code, without a long-lived client per user, inside the 256 MB limit (measure it); action items (kinds in `31-notify.md`) with the digest rule; the in-app conversation keeps working.
- **rules:** the four-state fault life cycle, `faultDeadline`, evidence upload, validation and `reviewEvidence` per fault type, the six fault types plus `routine_missed`, weekly penalty issued only when every fault is final, no points for going over a limit, trial end without a review window, rewards and penalties locked for a signed cycle. Table-driven tests for every pure function.
- **monitor:** `late_start`, mandatory camera, `fault.detected` at ticket open, no camera frame to any model.
- **schedule:** timetable sheet operations (blocks, repeat days, overlap checks, days off, row-level saves); committed routines with method, grace and weight; pending lowering from `commit` applied at week start, cancellable; finish early and ask for leave.
- **budget:** cycle total and week split (`even` or `manual`), one cycle amount per category, the managing account per category, bank accounts with full account number, holder, bank and bank-mail settings, plan validation (the checks box), the transfer list with VietQR, history summaries per week and cycle, the over-limit list.
- **ingest:** bank-mail settings per account, the test-transaction check used by setup and by the account card. For tests of the "valid signature" path with many receipt bodies, sign generated mail with a **test DKIM key** that exists only in the test environment and is trusted only there; the real sample receipt and the generated ones in `factory/fixtures/emails/` are private and never committed.
- **ai:** key-only setup with provider detection and model list from the provider, `/model` with the handover test, evidence reading as a proposal of facts, `draft_fault_answer`.
- **sync:** the five calendar rules with the reconciliation result, automatic interval and "sync now" for both providers, on-demand exports of the timetable and the budget history. Calendar acceptance runs against real Google and Apple test calendars when the intake form has the credentials; otherwise ask the owner once.
- **gateway and contracts:** every route in `docs/web-data-map.md`, each with a schema; the route-contract test.

### 3. Screens (one issue each, in this order)

Design system first (tokens, top bar with working VI/EN and dark switches, companion panel, cards, tabs, locked rows, scroll areas, pickers, the four skins), then: sign-in; first-time setup (five steps); home; schedule (four tabs, block details); timetable sheet; calendar connection; focus session; budget overview and transactions; unusual transactions; faults and penalties; debts; history; budget sheet (cycle and weeks, categories, bank accounts, rewards and penalties, transfer list, checks and signing); routines; messages; to do; settings (each section). Each issue covers the screen at 1440, 820 and 390 px, light and dark, every skin, `vi` and `en`, with loading, empty and error states.

Remove the M5 screens and routes that the canvas replaces once their replacement is merged; do not keep two versions of a screen.

### 4. Tests and acceptance

- `qa` rewrites the four scenario suites to the new flows (setup with required items, the budget sheet and transfer list, the fault life cycle with evidence, committed routines) on the shared demo seed.
- The all-screens test of M5 is replaced by the parity suite: for each screen it opens the build with the demo seed and checks regions, headings, controls and values against a checked-in description derived from the artboard (text and structure only; no private image enters git). `lead-fe` still looks at every screen itself.
- `docs/acceptance-guide.md` is rewritten for the owner: one page per screen, what to click, what must be seen, in the order of the playable artboard.
- Known small gaps on the canvas to resolve by question, not by guess: weekday chips on the routines cards are not translated in English; the English label of the "To do" tab.

**M6 is done when:** every screen has `PARITY PASS` at the three widths, in light and dark, in every skin and in both languages; `docs/web-data-map.md` is complete and the route-contract test is green; the four rewritten scenario suites and all unit and table-driven tests are green on `main`; no code, contract, locale key, test or doc still follows a superseded rule from the spec audit; the handoff states what was replaced and what the owner should check first.
