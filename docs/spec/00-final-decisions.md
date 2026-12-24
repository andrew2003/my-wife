# Final decisions

This file records the project owner's final decisions. When it conflicts with `docs/source/brainstorm-vi.md` or any other file, **this file wins**. The mechanics of each feature are described in the source document; this file states the conclusions, the glossary, and the places where the source still contains superseded text.

## Scope

- The demo includes **everything** the spec describes: both Telegram and Discord, self-learning receipt templates, Sheets and Calendar sync, the lunar calendar, onboarding, and the admin page.
- After the demo: Zalo, accountability partner, camera spoofing countermeasures, importing existing Google Calendar events, bill and subscription reminders, the "bad day" button, cycle report, voice messages, general email management.
- The work is organized as milestones M0–M6 in the milestone plan. The P0–P4 roadmap and the manual workflow tips in the source document are superseded.

## Language and Git

- The whole codebase is in English: code, comments, identifiers, documentation, issues, PRs, commit messages, branch names.
- UI text and bot messages live in locale files (`vi` and `en`); the default locale is Vietnamese.
- Commits follow Conventional Commits 1.0.0 and are enforced by commitlint locally and in CI. Details are in `CLAUDE.md`.

## Glossary

Use these English terms in identifiers, contracts and documentation.

| Vietnamese | English term | Meaning |
| --- | --- | --- |
| vòng (ngân sách) | budget cycle | A budget period of N weeks, N set by the user |
| mục | budget category | One line of the budget (food, transport, …) |
| nhãn Cần / Nên / Muốn / Quỹ | priority: `need` / `should` / `want` / `fund` | Label of a budget category |
| mục cố định / biến động | fixed / variable category | Fixed categories never produce surplus |
| phần dư | surplus | Money left at the end of a cycle in categories flagged to count |
| quỹ dự phòng | contingency fund | Source for allowed exceptions |
| mua sắm tương lai | future purchases | Category funded from a share of the surplus |
| danh sách mong muốn | wishlist | Items the user is saving for |
| ngân hàng | bank account | An account that holds a group of categories |
| mã chuyển khoản | transfer code | The memo code that links a transfer to a planned item |
| đối chiếu | reconciliation | Matching receipts against the weekly plan |
| bất thường | anomaly | A transaction the bot cannot classify; goes to the anomaly inbox, shown in the web as "unusual transactions" |
| biên lai lạ | unknown receipt | A receipt whose template has not been learned yet |
| mẫu biên lai | receipt template | A learned parser for one sender and layout; `learning` or `trusted` |
| đối soát số dư | balance reconciliation | Weekly comparison of expected and actual account balances |
| điều chuyển | internal transfer | Money moved between the user's own accounts |
| sổ nợ | debt ledger | Receivables and payables with friends |
| quỹ thu | income pool | Income waiting to be allocated to the next cycle |
| phạt | penalty | Money moved to penalty savings because of a rule violation |
| phạt treo | suspended penalty | A penalty accrued during trial mode, collected when the trial ends |
| tiết kiệm phạt | penalty savings | The locked account that receives penalties |
| trần phạt | penalty cap | Maximum penalty per week; the excess carries over |
| chế độ thử | trial mode | Initial period in which penalties are suspended |
| bản cam kết | commitment contract | The per-cycle summary of rules the user signs |
| khoá nới lỏng | loosening lock | Loosening a rule takes effect only from the next week or cycle |
| TKB | schedule | The weekly timetable of tasks; a timetable block is either a `task` or a `routine_block` |
| nhịp ngày | daily rhythm | Morning top-three pick and evening reflection |
| luật dồn việc | carry-over rule | What happens to an unfinished task |
| giám sát | focus monitoring | Required web presence and camera checks during work windows |
| tín hiệu cứng / mềm | hard / soft signal | Hard signals can add fault points; soft signals only nudge |
| tin khẩn | urgent message | The escalating "you lost focus" message asking for a reason |
| lý do | reason | The user's explanation, with per-type quotas |
| điểm lỗi / sổ lỗi | fault points / fault ledger | Accumulated hard faults |
| mốc phạt | penalty threshold | Fault-point level that triggers a penalty |
| thẻ miễn | waiver | A limited number of forgiven faults per week; not offered (`fault.waivers_per_week` is 0); kept only as a setting for a later decision |
| trả lời lỗi | fault answer | The reason and the evidence the user sends on a fault's card; replaces the separate appeal |
| bằng chứng | evidence | A file (image or PDF) of a kind accepted for the fault type, checked by code |
| việc cần xử lý | action item | Something the user must act on, computed from state; disappears when resolved |
| bảng ngân sách / bảng thời khoá biểu | budget sheet / timetable sheet | The only screens where the plan and the timetable are edited |
| bản thiết kế đã khoá | locked design canvas | The owner-approved design of every screen; the visual contract |
| danh sách được phép | allowlist | The Gmail addresses the admin allows to sign in |
| giám sát giảm dần | tapering supervision | Levels from full monitoring down to "graduated" |
| nhịp sinh hoạt | routines | Sleep, meals and rest, managed separately from work tasks |
| mức: tắt / chỉ nhắc / nhắc + ghi nhận / cam kết | level: `off` / `remind` / `track` / `commit` | Routine management level |
| ảnh dậy | wake-up photo | The check-in photo sent in chat with a random challenge |
| giờ yên lặng | quiet hours | Hours in which only wake-up and urgent messages are sent |
| bản tin sáng / tối | morning / evening digest | Batched non-urgent messages |
| hộp thư / tin nhắn | inbox / conversation | In-app conversation holding every bot message and pending question |
| ghi nhanh | quick capture | Logging a cash expense or a task by chatting |
| thiết lập ban đầu | onboarding / first-time setup | Shown only on the first sign-in, with required and optional items |
| người vợ (persona) | persona | The bot's voice, strictness and memory, independent of the model |
| bài kiểm tra bàn giao | handover test | Fixed questions a new model must pass before it is enabled |

## Principles

- Every setting is user-configurable; every number in the spec is a default.
- The web app is where users view and edit, including in-app sheet views. The Google Sheet is kept in sync both ways for plan data only (see `41-sync.md` and ADR 0015); calendars (Google or Apple) are one-way mirrors.
- The bot never moves money.
- Money rules, fault points and penalties are decided by code; the LLM only proposes.
- The end goal is habit: supervision tapers until the user "graduates".

## Budget

- The budget runs in cycles of N weeks. The budget week and the schedule week share the same first day.
- Opening a cycle: ask "anything new?", the user transfers money into the right accounts, the bot verifies by receipt and only then opens the cycle. If money is short, wait or let the user lower the amounts.
- Bank emails arrive by **forwarding** to a per-user address, verified with the bank domain's DKIM signature. **No Gmail OAuth.** Any mention in the source of an "email reading job" or Gmail read permission is superseded.
- No receipt samples are needed up front. The bot reads a new template with an LLM, verifies it, generates a parser, promotes the template after N matches and demotes it when the bank changes the layout.
- International cards, internal transfers, refunds, cash withdrawals, bank fees, debts, shared group expenses and income follow the tables in the source document.
- An overdue receivable automatically becomes an expense.
- Weekly balance reconciliation is the backstop that catches spending without receipts.

## Penalties

- Overspending penalty: 100% of the excess, deducted from next week's limit of the same category.
- Monitoring and routine penalties: deducted from `want` categories in the order the user sets, never from `need` categories.
- Penalties go to a separate **penalty savings** account. They do not count toward the fixed savings contribution or the surplus share. The money may not be spent; withdrawing it is a serious violation that must be repaid with an extra penalty. It unlocks only under the condition written in the commitment contract.
- There is a weekly penalty cap; the excess carries over to the next week.
- Trial mode with suspended penalties: computed as if real, faults caused by the system are waived automatically, and at the end of the trial the total becomes a real penalty paid at once or over K weeks. Leaving trial mode does not erase suspended penalties.
- Every fault has one life cycle with four states (awaiting reason, recorded, under review, final). The reason and the evidence are sent together on the fault's card, per fault, until the week closes; then the fault is final. There is no separate appeal window.
- Going over a category limit gives no fault points.
- The user signs a commitment contract per cycle. Tightening a rule applies immediately; loosening applies only from the next week or cycle.

## Schedule and monitoring

- The user must keep the web app open during self-defined work windows. No device blocking.
- The user ticks tasks off themselves. The bot never sends "task completed" messages.
- Camera analysis runs in the browser. No camera frame is ever sent to a model. The camera is mandatory for monitored blocks; the user is warned when the permission is blocked.
- Only hard signals add fault points. Soft signals only nudge.
- Camera monitoring requires a computer. Phones use the checklist, the countdown and chat.
- Routines are a separate layer with four levels; by default no camera and no penalty. Any routine can be raised to `commit` with its own check-in method, grace period and fault weight. Raising applies at once; lowering from `commit` applies from the next week.
- Waking up is proven by a photo sent in chat with a random challenge, graded by a vision model. That photo passes through the chat channel and the LLM provider, so it needs its own consent; it is deleted after grading; a failed one is deleted when its fault is final, and no later than the time the privacy notice states (24 hours by default).

## Messaging

- Channels: Telegram and Discord. Each user connects their own bot and picks quiet hours (ADR 0022).
- Only wake-up and urgent messages are sent during quiet hours.
- Ordinary messages are batched into a morning and an evening digest. Every message also appears in the in-app conversation.
- "To do" is a main tab listing open action items computed from state. The bot sends a digest of them only when the list is not empty and never repeats an item it already messaged about.
- Every question from the bot has quick-reply buttons.

## AI inside the product

- Each user brings their own API key and enters only the key. The provider and the model list come from the provider; the model is changed only with the `/model` chat command.
- Persona, memory, history and the tool set live on the My Wife side, so switching models never creates a "new wife". A switch must pass the handover test.
- When the LLM fails or runs out of credit: the countdown, the rules, the penalties, trusted receipt templates and the buttons keep working.

## Technical

- Microservices, TypeScript for both front end and back end. Details in `CLAUDE.md` and the source document.
- Demo infrastructure: one domain, Cloudflare Tunnel for HTTPS, Cloudflare Email Routing for inbound mail.
- Full GitHub workflow: PRs, required CI, Conventional Commits, protected `main`.
- Web sign-in is Google with a Gmail address, the only method. The admin keeps an allowlist of addresses; there are no invitations and no magic links.
- The web has no "download my data" and no account deletion. Budget history and the timetable can be exported to Google Sheets.
- The site is responsive (desktop, tablet, phone) from one layout; there is no "install on the home screen" step.

## Target machine

- Development and the demo run on one machine with 16 GB RAM and a 6-core CPU without integrated graphics. The resource budget in `CLAUDE.md` is binding: at most two parallel workers, one shared infrastructure stack, all services in one process for development and end-to-end tests.
- Camera analysis must work without a GPU (CPU delegate fallback).

## How questions reach the owner

- The owner drives the project with `scripts/run.sh test|run|stop|status|log`. The self-test (`test`) must pass 100% before `run` starts.
- Questions are stored locally and shown by `scripts/run.sh status`. Questions are not sent over Telegram. Mentions in the source of "asking via Telegram" or a start command are superseded.
- Every automated role defaults to Sonnet, except the front-end lead, which defaults to Opus; the model per role is set in the local configuration.

## Design lock of 2026-12-15

The owner reviewed the first web redesign, rejected it, completed the design canvas screen by screen and locked it on 2026-12-15. The decisions taken during that work are written into the domain specs; this section lists them so a reader can find them in one place. Screens are described in `60-web.md`.

- **Visual contract:** the locked canvas fixes the look of every screen; a web change is merged only after a visual parity review (ADR 0023).
- **One place to edit:** the budget sheet for the budget plan, the timetable sheet for the schedule, the routines tab for routines, the faults and penalties tab for faults. Summary screens are read-only.
- **Lists** scroll inside their own area on every screen. **Typed inputs** (time pickers and so on) everywhere.
- **Sign-in and setup:** Gmail only; setup only on the first sign-in, with required items (own chat bot, API key, time zone, camera, two bank accounts with bank mail and a test transaction, the signed commitment) and optional ones (tour, schedule and budget questions, calendars).
- **Bank mail:** receipts arrive at the sign-in Gmail and are forwarded to the per-user address; the user commits to this. No Gmail OAuth.
- **Budget:** one amount per category for the whole cycle; each category belongs to one bank account; week limits are an even split or entered by hand; bank accounts hold the full account number for VietQR and their bank-mail settings; rewards and penalties are locked for a signed cycle; history per week and cycle with export to Google Sheets.
- **Calendars:** the five rules in `41-sync.md` (web is the source of truth, one stable id, automatic and manual sync, one content setting, reconciliation with no silent failure).
- **Faults:** six types with points (`late_start`, `no_face`, `camera_off`, `tab_away`, `wake_late`, `bedtime_missed`), plus `routine_missed` for another routine the user commits to; each type has its own accepted evidence.
- **Time zone:** on a change, clock times stay the same and the running week keeps its closing instant.
- **Chat commands:** system defaults are fixed and always on; the user's own commands (prompt template, mood, shortcut) can be created, edited, switched and deleted.
- **Languages:** the VI/EN switch works on the whole site.
