import type { FaultOutcome, FaultStatus } from "@my-wife/contracts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** 1970-01-01 was a Thursday; the first Monday after it is four days later. */
const MONDAY_OFFSET_MS = 4 * DAY_MS;

/**
 * Pure: the next week close after `at`, with weeks of seven UTC days starting on Monday.
 * Used when no per-user week boundary is supplied (see docs/decisions.md).
 */
export function defaultWeekClose(at: Date): Date {
  const week = 7 * DAY_MS;
  const index = Math.floor((at.getTime() - MONDAY_OFFSET_MS) / week);
  return new Date((index + 1) * week + MONDAY_OFFSET_MS);
}

/**
 * Pure: `faultDeadline` is the week close; a fault that happens less than `minAnswerHours`
 * before it keeps `minAnswerHours` after the fault (docs/spec/12-rules.md).
 */
export function computeFaultDeadline(input: {
  occurredAt: Date;
  weekCloseAt: Date;
  minAnswerHours: number;
}): Date {
  const floor = input.occurredAt.getTime() + input.minAnswerHours * HOUR_MS;
  return new Date(Math.max(input.weekCloseAt.getTime(), floor));
}

/** Pure: reason and evidence can be added only until the fault is final. */
export function canAnswer(status: FaultStatus): boolean {
  return status !== "final";
}

/** Pure: outcomes that take the fault out of the week's total. */
export function outcomeCounts(outcome: FaultOutcome | null): boolean {
  return outcome !== "accepted" && outcome !== "waived_system";
}
