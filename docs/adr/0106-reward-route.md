# ADR 0106: Reward route

Status: accepted (2026-12-19). #1184, MW-485, gap B-23 of `docs/web-data-map.md`, answer A of Q-AX. Spec: `docs/spec/60-web.md` section 7 (budget) and `docs/spec/12-rules.md` section 3 step 5.

## Context

The penalties tab shows the clean streak, the next unlock and the unlocked rewards. No route served them, and the gateway already forwards `/rewards` to `rules`.

## Decision

Additive only.

- `rules/api.ts`: `RewardUnlockedItemSchema`, `RewardProgressSchema` and `RewardsResponseSchema`.
- `GET /rewards` in `rules` returns `streakDays`, `wholeWeeks`, `runningWeekCleanDays`, `runningWeekFirstDay`, `nextUnlockDays` (`reward.clean_streak_days`), `amountVnd` (`reward.unlock_amount_vnd`), `categoryId` (null is the penalty fund) and `unlocked` (week, date, streak days, amount; newest first).
- `streakDays` = `wholeWeeks` x 7 + `runningWeekCleanDays`, display only. The bonus money counts `wholeWeeks` only, which is the unchanged weekly rule.
- Running-week clean days are the full days since the week start. A fault with points that is not yet waived or overturned resets them to the full days after its day, and drops the whole weeks.
- `RewardStore` gains `list(userId)`; the Drizzle store implements it.

## Consequences

No breaking change, no migration. Days are 24 hours from the week start, so a day with a clock change is off by an hour at most.
