# 0065. Setting keys for the setup step 2 answers

- Status: accepted
- Date: 2026-12-17
- Issue: #895 (MW-348)

## Context

Step 2 of first-time setup asks for more than the registry could hold: work or study hours, best
focus hours, the budget per cycle, and (owner answer Q-0025) a free-text fixed-costs field and the
bank in use. The setup-answer route (ADR 0064) stores answers under registry keys.

## Decision

Add these keys to the settings registry, all user scope. Identity accepts them as setup answers.

| Key                         | Value                   | Default | Owner    |
| --------------------------- | ----------------------- | ------- | -------- |
| `schedule.work_start`       | time of day             | 08:00   | schedule |
| `schedule.work_end`         | time of day             | 17:30   | schedule |
| `schedule.best_focus_start` | time of day             | 08:00   | schedule |
| `schedule.best_focus_end`   | time of day             | 12:00   | schedule |
| `budget.cycle_total_vnd`    | integer VND, 0 or more  | 0       | budget   |
| `budget.fixed_costs_note`   | text, at most 500 chars | empty   | budget   |
| `budget.first_account_bank` | text, at most 100 chars | empty   | budget   |

- The time defaults follow the standard day template (spec 40 section 7).
- 0 and empty text mean "not given".
- Start and end are separate keys, so each field can be left blank. The order of a pair is not
  checked: work may pass midnight, and the consumer of the keys decides how to read it.
- The bank is the name as typed, not a `bankBin`: step 4 uses it only as a prefill.
- The fixed-costs text is untrusted input: it is shown, never parsed or followed.

## Consequences

- MW-349 (day template) reads the four schedule keys; MW-350 (first budget draft) reads the
  cycle total and the note.
- The identity store reads `jsonb` setting values without Drizzle's decoder, which would turn a
  stored text such as "123" into a number.
