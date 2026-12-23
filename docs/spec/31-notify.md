# Notify service

Owner: `notify`. Delivery of every message to the user over Telegram, Discord and web push; the in-app conversation; action items; quiet hours; digests; questions with quick-reply buttons. Telegram and Discord sit behind one shared adapter interface. Each user connects their own bot (ADR 0022).

## 1. Message classes

| Class | Examples | Delivery |
| --- | --- | --- |
| `urgent` | "you lost focus", penalty due, wake-up message | Immediately, including quiet hours |
| `timed` | Reminder at an exact time (bedtime, task end) | At the time; during quiet hours only the wake-up message passes |
| `question` | Any message with quick-reply buttons | Immediately unless quiet hours; expires after `notify.question_expiry_hours` |
| `digest` | Everything non-urgent | Batched into the morning digest (`notify.morning_digest_time`: today's schedule, remaining limits, debts due) and the evening digest (`notify.evening_digest_time`) |

Quiet hours (`notify.quiet_hours`): only wake-up and urgent messages are sent. All others wait for the morning digest. Single messages are reserved for time-critical events or questions. Every message, in every class, also appears in the in-app **inbox**, even if chat delivery failed. Urgent messages are rate-limited to one per `monitor.urgent_min_gap_minutes` (enforced here as well as in monitor). A gap set longer than the default is not applied: when such a value is saved, `notify` says in Messages that the default is used.

## 2. Channel adapter interface

`ChatChannel` (contract in `packages/contracts`): `send(message)`, `sendQuestion(message, buttons)`, `parseReply(update)`, `sendPhotoRequest`, `receivePhoto`, `link(userToken)`, `health()`. Implementations: Telegram, Discord. The user picks the channel and enters the credentials of their own bot (Telegram: bot token and bot username; Discord: bot token, application id and public key). In the link flow the bot sends the user a six-digit code (Telegram: after Start; Discord: in reply to `/link` without a code) and `notify` records a `channel_link` when the user types that code in the web. Updates arrive by webhook per user; sending is an HTTPS call with the user's token, with no long-lived client per user. Zalo is out of scope.

## 3. Questions and replies

Every question from the bot has quick-reply buttons. A question has `id`, `source_service`, `kind` (for example `budget_category`, `routine_checkin`, `carry_over`, `supervision_taper`), options with stable values, and `expires_at`.

State machine:

`created` -> `delivered` -> `answered` | `expired` | `cancelled`.

| From | Trigger | To |
| --- | --- | --- |
| `created` | adapter accepted | `delivered`, retried `notify.delivery_retries` times with backoff, otherwise `delivered_inbox_only` |
| `delivered` | user taps a button (chat or web) | `answered` (emit `notify.reply_received`) |
| `delivered` | `expires_at` | `expired` (the owning service applies its deadline rule) |
| `created`/`delivered` | owning service cancels | `cancelled` |

A reply is idempotent: the second tap on a button of an answered question changes nothing. A reply from a chat identity not linked to the user is ignored. Replies from chat are data; free text is passed to `ai` as a user message.

## 4. Conversation and action items

**Conversation** ("Messages"): every bot message and question, with the buttons usable from the web, filterable by service and state. Retention `notify.inbox_retention_days`. Wherever other specs say "inbox", they mean this conversation.

**Action items** ("To do"): the list of things the user must act on, computed from current state by the owning services and collected by `notify`. An item has `kind`, `owner_service`, `ref`, `title` key and parameters, `opened_at`, `urgent`, `due_at?` and a link to where it is resolved. It exists while its condition is true and disappears when it is resolved; there is no read or unread state and no informational item. `opened_at` is when the condition began (the owner's time, else the first time `notify` heard of it). `urgent` is true for every kind except `setup_incomplete`, unless the owner says otherwise (ADR 0058).

| Kind | Exists while |
| --- | --- |
| `fault_pending_reason` | a fault is in `pending_reason` |
| `penalty_due` | a penalty is `due` |
| `transaction_unassigned` | a transaction waits for a category |
| `template_confirmation` | a new mail template waits for confirmation |
| `balance_mismatch` | a balance check found a difference |
| `cycle_funding` | a transfer of the transfer list is not confirmed by receipt |
| `commitment_unsigned` | the next cycle's commitment is not signed and the cycle is near |
| `channel_unhealthy` | the chat bot, the API key, bank mail forwarding or a calendar link fails |
| `setup_incomplete` | an optional setup item is still empty |
| `question_open` | a bot question waits for an answer |
| `task_late` | a task block of today is over and its task is not done, cancelled, carried or on leave |
| `calendar_not_connected` | a calendar the user chose to sync has no connection |

Digest rule: the bot sends an action-item digest only when the list is not empty, at the digest times, and never repeats an item it has already sent a message about (an item is mentioned again only when its `due_at` comes within `notify.todo_due_reminder_hours`). The user can switch this digest off with `notify.todo_digest_enabled` (default on); the items stay on the list and are mentioned by the first digest after it is switched on again.

## 5. Web push

PWA web push for urgent messages and the wake-up message. The manifest and service worker exist only to deliver push; no install prompt or install text is shown anywhere. On iOS web push works only after the user adds the site to the home screen, so on iOS the chat channel is the reliable one (documented in the acceptance guide); subscriptions stored per device; stale subscriptions are removed when the push service reports them gone.

## 6. Data

`channel_link`, `message` (class, body key and params, locale, delivery per channel), `question`, `digest_batch`, `push_subscription`, `delivery_attempt`.

Messages carry a locale key and parameters, never a prebuilt string; text is rendered from the `vi` or `en` locale files at delivery.

## 7. Events

Published: `notify.sent`, `notify.delivery_failed`, `notify.reply_received`, `notify.question_expired`, `channel.linked`, `channel.unhealthy`, `digest.sent`.

Consumed: `ask.*` (questions), `penalty.issued`, `penalty.due`, `urgent.sent`, `routine.reminder_due`, `routine.wake_challenge_sent`, `rhythm.*_due`, `anomaly.opened`, `debt.overdue`, `review.ready`, `cycle.*`, `user.updated`.

## 8. Acceptance

1. Given quiet hours 23:00-06:30 and a non-urgent message at 02:00, Then it is not sent and appears in the morning digest and the inbox.
2. Given a wake-up message at 06:00 with quiet hours until 06:30, Then it is sent immediately.
3. Given a question with three buttons, When the user taps one in Telegram and later another in the web, Then only the first reply counts.
4. Given the chat adapter is down, Then the message is in the inbox, a retry follows the backoff, and `notify.delivery_failed` is emitted after retries.
5. Given two urgent messages within 5 minutes, Then one is sent.
6. Given a question that expires, Then `notify.question_expired` triggers the owning service's deadline rule.
7. Given no open action item at the digest time, Then no action-item digest is sent.
8. Given an item the bot already messaged about, Then the next digest does not list it again.
9. Given a fault leaves `pending_reason`, Then its action item is gone on the next read.
10. Given a wrong or expired six-digit code typed in the web, or a message from another chat identity, Then the channel is not linked.
11. Given a stored bot token, Then no API response or log line contains it.
