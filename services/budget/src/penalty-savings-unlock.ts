import { nextCycleFirstDay } from "./next-cycle";

/** Unlock condition of the penalty savings account, in the shape of the commitment contract. */
export interface PenaltySavingsUnlock {
  kind: "maturity_date" | "goal";
  value: string;
}

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

/**
 * Pure: the default unlock condition `end_of_first_cycle_after_trial` (spec 02 defaults), as a
 * maturity date. The trial is counted from the first day of the first cycle for `trialWeeks`
 * whole weeks; the unlock is the last day of the first cycle that starts on or after the end of
 * the trial.
 */
export function defaultPenaltySavingsUnlock(input: {
  firstDay: string;
  cycleWeeks: number;
  trialWeeks: number;
}): PenaltySavingsUnlock {
  const { firstDay, cycleWeeks, trialWeeks } = input;
  const trialEnd = Date.parse(`${firstDay}T00:00:00.000Z`) + trialWeeks * WEEK_DAYS * DAY_MS;
  let start = firstDay;
  while (Date.parse(`${start}T00:00:00.000Z`) < trialEnd) {
    start = nextCycleFirstDay(start, cycleWeeks);
  }
  const last = Date.parse(`${nextCycleFirstDay(start, cycleWeeks)}T00:00:00.000Z`) - DAY_MS;
  return { kind: "maturity_date", value: new Date(last).toISOString().slice(0, 10) };
}
