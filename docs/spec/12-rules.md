# Rules service

Owner: `rules`. Fault points, penalties, trial mode, waivers, evidence review, the commitment contract and the loosening lock. Principles 3 and 4: penalties rest only on hard facts, with an audit trail and the right to answer with evidence; code decides, the LLM only proposes.

## 1. Pure functions (each with table-driven tests)

All take explicit inputs and `now`; none read the clock or the database.

| Function | Input | Output |
| --- | --- | --- |
| `computeOverspendPenalty` | category priority, weekly limit, spent, exception used, settings | excess, penalty amount, limit deduction, warning-only flag for `need` when `penalty.need_overspend_mode` is `warn_only` |
| `scoreFault` | fault type, reason (none / honest / quota-exceeded), settings | points |
| `reviewEvidence` | fault type, fault time span, recorded facts, evidence facts read from the files (kind, date and time, matched content) | `accepted`, `partly_accepted` or `kept`, with the points that remain |
| `faultDeadline` | fault time, week close instant, settings | the instant after which the fault is final |
| `applyWaivers` | faults in the week, waivers available, system-fault flags | faults waived, points left |
| `computePenaltyForWeek` | fault points, thresholds, weekly cap, carried debt | penalty amount, capped amount, new carry-over |
| `allocatePenaltySource` | penalty amount, user's ordered `want` list with remaining limits | deductions per category, shortfall (becomes penalty debt) |
| `settleTrial` | suspended entries, installments K | real penalty schedule |
| `isLooseningChange` | old rule, new rule | boolean; decides effective-from |
| `computeWithdrawalPenalty` | withdrawn amount, settings | repayment plus extra penalty |
| `clearPoints` | week result, settings | points to clear, reward eligibility |

Re-running a function on the stored inputs must give the original output unless a review changed an input.

## 2. Fault points

- Only **hard signals** add points. Soft signals (looking away, head down, yawning, drowsy, late-night label) never add points. Going over a category limit is **not** a fault and gives no points (section 3).
- There are six fault types:

| Fault type | Hard fact behind it | Source |
| --- | --- | --- |
| `late_start` | A monitored block started and no camera signal arrived within `monitor.late_start_grace_minutes` (a camera block counts as started only after its first camera signal) | monitor |
| `no_face` | The camera saw no face for `monitor.no_face_seconds` | monitor |
| `camera_off` | The camera track ended or was covered, or the heartbeat was lost (`heartbeat_lost`) | monitor |
| `tab_away` | The work tab was hidden or blurred for `monitor.tab_away_seconds` | monitor |
| `wake_late` | No accepted wake-up check-in before wake time plus grace, at level `commit` | routines |
| `bedtime_missed` | The web was still active after the committed bedtime, at level `commit` | routines |

- A routine other than sleep and wake-up that the user sets to `commit` produces a fault of type `routine_missed` with the weight the user gave that routine (`22-routines.md`); it follows the same life cycle and accepts the generic evidence of the table below ("proof of time").
- Points = `fault.weight.<type>` times the reason multiplier: an honest reason is lighter (`fault.reason_multiplier_percent.honest`), silence is full (`silent`). A reason beyond the per-type weekly quota (`reason.quota_per_week`) is treated as `silent`.
- Each fault is scored with the rules in force when it happened (point-in-time). A later rule change never rewrites recorded faults.
- A fault entry holds: `type`, `occurred_at`, `time_span`, `facts`, `signal_ref`, `reason?`, `evidence[]`, `weight_snapshot`, `points`, `status`, `outcome?`, `final_at?`, `system_cause?`.

### Fault life cycle

One fault, one card, four states: `pending_reason` -> `recorded` -> `under_review` -> `final`.

| From | Trigger | To |
| --- | --- | --- |
| (new) | `fault.detected` | `pending_reason`; no points are counted yet; the user is asked at once |
| `pending_reason` | reason given, no evidence | `recorded` with the honest multiplier |
| `pending_reason` | `monitor.urgent_silent_fault_after_seconds` passed with no reason since the question was delivered (`urgent.sent`; for a routine fault, when a chat took the question `rules` asks through `notify`) | `recorded` with full points; the user may still add a reason or evidence |
| `pending_reason` / `recorded` | reason given together with at least one valid evidence file | `under_review`; this fault's points are not counted while it is reviewed |
| `under_review` | `reviewEvidence` returns | `final` with outcome `accepted` (points cancelled), `partly_accepted` (points reduced by the honest multiplier) or `kept` |
| `pending_reason` / `recorded` / `under_review` | the fault overlaps an admin incident or a platform outage (also one declared or found later), a confirmed misread, or it falls in a sick, travel or holiday period (`20-schedule.md` section 6) | `final` with outcome `waived_system` (removed from totals, shown in the report) |
| `pending_reason` / `recorded` | the fault's deadline passes | `final` with the points it has (`pending_reason` gets full points if the question was delivered in time, else none) |

Rules:

- The reason and the evidence are sent in one action on the fault's card. The user may add to them until the deadline. Nothing can be changed after `final`.
- A question never delivered is never silent: the fault gets no points at its deadline. It was delivered in time when at least `monitor.urgent_silent_fault_after_seconds` remained before the deadline; a value above the default counts as the default here, so the setting cannot exempt a delivered question. The user can answer the card either way (ADR 0147).
- A routine fault (`wake_late`, `bedtime_missed`, `routine_missed`) has no urgent message: `rules` asks for its reason through `notify`. Only a chat (Telegram or Discord) taking that message is proof of asking; the list in Messages, web push, the late report, a check-in reminder and the wake button are not. Quiet hours hold the question, and `rules` tries again until it is delivered, the fault is no longer `pending_reason` or its deadline passes (ADR 0148).
- The deadline (`faultDeadline`) is the week close. A fault that happens less than `fault.min_answer_hours` before the week close keeps that many hours; the week's penalty waits for it.
- A review still running at the deadline finishes first (at most `evidence.review_max_hours`); the week's penalty is issued only when every fault of the week is `final`.
- Waiver cards (`fault.waivers_per_week`, default 0) are not offered in the web; the setting stays for a later decision.

### Evidence

Each fault type accepts only the kinds below. A file is a JPG, PNG or PDF of at most `evidence.max_file_mb`, with a readable date and time. The system log of the fault is attached automatically.

| Fault type | Accepted evidence | Matching rule |
| --- | --- | --- |
| `late_start` | Screenshot of a meeting or work calendar with the time; screenshot of a work message with the time; a confirmation letter from the workplace (PDF) | The time on the evidence covers the late period, at least the grace time (see the paragraph on the time span of a monitor fault below); a connected calendar is compared too |
| `no_face` | Screenshot of the call log with the time; screenshot of a message with the time; related documents (PDF) | The time matches the period with no face |
| `camera_off` | Photo of the device's error message; outage notice from the network provider | The server log is checked first; a platform fault is waived without evidence |
| `tab_away` | Screenshot of the work application that was open, with the time | The time falls inside the period away and the content is the work of that block |
| `wake_late` | The original photo taken before the deadline but sent late; a medical note (PDF); an early train, bus or flight ticket | The capture time stored in the original file is compared with wake time plus grace; a re-sent copy without capture time is not accepted |
| `routine_missed` | Proof of time: a screenshot or document showing that the routine was done or was impossible at the stated time (a message, a receipt, a ticket, a medical note as PDF) | The time on the evidence falls inside the check-in window plus grace |
| `bedtime_missed` | Screenshot of a night work schedule with the time; screenshot of a work message with the time | The time matches the period the web was active after bedtime |

Review in five steps, all decided by code: check the format and size; read the date and time in the file; compare with the time span of the fault; compare the content with the recorded facts; apply `reviewEvidence`. The user's model may be used to read the file (consent `evidence`); what it returns is a proposal of facts, never the outcome. A file whose date and time cannot be read is refused at upload with the reason, and the fault does not move to `under_review`. Evidence files are stored encrypted until `evidence.retention_days` after the fault is final, then deleted.

The time span of a monitor fault runs from the start of its signal to its end, and is at least as long as the signal had to last for the fault to open. While the signal goes on it reaches the time of the review. Excusing evidence for a `late_start` has to cover that minimum, not the whole span (ADR 0137).

## 3. Weekly penalty computation

1. When the week has closed and every fault of the week is `final`, sum the points of the faults (excluding outcomes `accepted` and `waived_system`).
2. Find the highest threshold reached in `fault.thresholds`; its `amount_vnd` is the raw monitoring penalty.
3. Add carried penalty debt, then cap at `penalty.weekly_cap_vnd`; the excess carries to next week as penalty debt.
4. `allocatePenaltySource`: deduct from `want` categories in `penalty.want_deduction_order`, never from `need`. If the sources are exhausted the shortfall becomes penalty debt and carries over.
5. A clean week (zero recorded points) clears accumulated points when `fault.clean_week_clears_points`; a clean streak of `reward.clean_streak_days` unlocks `reward.unlock_amount_vnd` in a `want` category or from the penalty fund as the user configured.

Going over a category limit (from `budget`) is separate and gives no fault points: 100% of the excess is deducted from next week's limit of the same category, shown in its own list on the faults and penalties screen. The cap above applies to monitoring and routine penalties only. A receipt booked under the wrong category is corrected in the unusual-transactions tab and the excess is recomputed. Both kinds create entries in the penalty ledger.

## 4. Penalty ledger and penalty savings

Penalty ledger entry: `id`, `source` (`overspend`, `monitoring`, `routine`, `withdrawal`), `amount_vnd`, `status` (`suspended`, `due`, `paid`), `due_date`, `transfer_code` (`MW-PH-...`), `payment_transaction_id?`, `audit_refs[]`.

| From | Trigger | To |
| --- | --- | --- |
| (new, outside trial) | penalty computed | `due` |
| (new, in trial) | penalty computed | `suspended` |
| `suspended` | trial ends | `due` (single payment or K installments) |
| `suspended` | a fault behind it ends `accepted` or `waived_system` before its week is final | recomputed with audit |
| `due` | receipt for the `MW-PH-...` code received in the penalty savings account | `paid` |
| `due` | past `due_date` + `penalty.payment_grace_days` | still `due`, result `penalty_unpaid`, reminder escalation, carried like normal debt |

Penalty savings is a separate bank account. It does not count toward the fixed savings contribution or the surplus share. Money out of it is a serious violation: the user must repay it and pay `penalty.withdrawal_extra_percent` extra (`computeWithdrawalPenalty`). Detection comes from receipts and weekly balance reconciliation (`penalty_savings.withdrawal_detected`). It unlocks only under the condition written in the commitment contract (a maturity date or a goal); changing the condition is a loosening change.

## 5. Trial mode

- Length `trial.weeks` whole budget weeks. The trial starts at the first budget week start after the commitment is signed and its clock is independent of cycles. A fault in the partial week between signing and that start is scored and recorded as `suspended` like the trial faults but is not counted as a trial week.
- Inside the trial, all fault points, thresholds and amounts are computed as if real, but entries are `suspended`; the weekly report states "suspended penalties so far: X VND".
- Rule changes in the trial apply only to later faults (point-in-time rule lock).
- Automatic waivers (`waived_system`): admin incident, server heartbeat gap overlapping a platform outage, a confirmed misread.
- End: send a per-fault summary. Every fault of the trial is already final (each week was closed), so there is no extra review window: suspended totals become real `due` entries, paid at once or in `trial.installments_k` equal installments (K fixed when trial is enabled, immutable afterwards).
- Turning off the trial early ends it immediately. Deleting the account does not erase suspended penalties (see `40-identity-onboarding.md`).

## 6. Commitment contract

Per cycle the user signs a contract summarizing: budget rules, supervision windows, penalty thresholds and cap, routines at `commit` level, and the penalty-savings unlock condition. A signed version is immutable and versioned. The contract id is attached to the cycle and to each penalty entry.

Loosening lock: tightening takes effect immediately; loosening (lower penalty, fewer supervision hours, switching `commit` off, raising a `want` limit, changing the unlock condition) takes effect from `loosening.effective_from` (next week; next cycle for budget rules). `isLooseningChange` is the single decision function. The effective date is shown in the UI and stored. The rewards and penalties section of a signed cycle cannot be edited at all; changes are made for the next cycle and take effect when it is signed.

## 7. Answering a fault

`rules` owns the fault card API, the evidence upload and the reason quota (`reason.quota_per_week`); it publishes `evidence.submitted` and `reason.given` is consumed from the ticket or from the card. `rules` times out a silent `pending_reason` fault by itself, `monitor.urgent_silent_fault_after_seconds` after `urgent.sent` reports the question delivered, or after `notify` reports that a chat took the question about a routine fault; `reason.expired` from `monitor` is informational.

There is no separate appeal with its own window. The only way to contest a fault is the reason-and-evidence action on its card, per fault, until the fault's deadline (section 2). A classification of a transaction is corrected in the unusual-transactions tab of the budget, also after the week closed: the excess and the next week's limit deduction are recomputed with an audit record. A wake-photo grade is contested by answering the `wake_late` fault with the original photo.

## 8. Events

Published: `fault.opened`, `fault.recorded`, `fault.under_review`, `fault.final` (with outcome), `penalty.issued`, `penalty.suspended`, `penalty.due`, `penalty.paid`, `penalty.unpaid`, `penalty.cap_carried`, `trial.started`, `trial.ended`, `trial.settled`, `contract.signed`, `rule.changed` (with `effective_from`), `reward.unlocked`.

Consumed: `overspend.detected`, `fault.detected`, `reason.given`, `evidence.submitted`, `routine.late_detected`, `routine.late_withdrawn` (ADR 0153), `txn.recorded` (penalty payments and withdrawals), `penalty_savings.withdrawal_detected`, `incident.declared`, `special_mode.started`, `week.closed`, `cycle.opened`.

## 9. Acceptance

1. Given thresholds `[6 -> 20,000; 12 -> 50,000]`, When a week has 7 points, Then raw penalty is 20,000; with 12 points 50,000.
2. Given a weekly cap 30,000 and a raw penalty 50,000, Then 30,000 is issued and 20,000 carries to next week.
3. Given a `need` category overspend and the default `penalty.need_overspend_mode` = `penalize`, Then the penalty is computed like other groups and an `overspend` ledger entry exists. Given the mode is `warn_only`, Then a warning is sent and no penalty entry exists.
4. Given the user is in trial, When a penalty is computed, Then it is `suspended`, and no payment request is sent.
5. Given a fault inside an admin-declared incident, Then it becomes `waived_system` and the report shows it.
6. Given a loosening change on Wednesday, Then the effective date is the next week start; a tightening change is effective immediately.
7. Given an outflow from penalty savings, Then a withdrawal penalty with `penalty.withdrawal_extra_percent` is issued and flagged.
8. Given the `want` list has insufficient remaining limit for a penalty, Then the shortfall is penalty debt carried over.
9. Given a fault in `pending_reason` and no answer when the week closes, Then it is `final` with full points.
10. Given a reason with one valid evidence file, Then the fault is `under_review` and its points are not in the week's running total.
11. Given evidence whose time does not overlap the fault's time span, Then the outcome is `kept` and the points stay.
12. Given a file that is not JPG, PNG or PDF, or is larger than `evidence.max_file_mb`, Then the upload is refused and the fault does not change state.
13. Given a fault 2 hours before the week close and `fault.min_answer_hours` = 12, Then its deadline is 12 hours after it happened and the week's penalty is issued only after that.
14. Given a `want` category over its limit, Then no fault exists and no points are added; only next week's limit is reduced.
15. Given a fault is `final`, Then no reason or evidence can be added.
