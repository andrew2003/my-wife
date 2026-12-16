import type { BlockState } from "./day-blocks";

export type DayOutcome = "all_done" | "something_late" | "in_progress" | "nothing_yet";

export interface OutcomeBlock {
  occurrence: { state: BlockState; minutesLate: number | null };
}

/**
 * Pure: the outcome of one day from the states of its blocks (hard facts only).
 * A missed block, or one that started or was checked in more than `graceMinutes` after its
 * start, makes the day late. Otherwise a running block, or a mix of finished and not yet
 * started blocks, is in progress. Leave blocks are neutral. Nothing counted means nothing yet.
 */
export function deriveDayOutcome(blocks: OutcomeBlock[], graceMinutes: number): DayOutcome {
  const counted = blocks.filter(
    (x) => x.occurrence.state !== "leave_granted" && x.occurrence.state !== "leave_requested",
  );
  const finished = (s: BlockState) => s === "done" || s === "finished_early";
  if (
    counted.some(
      ({ occurrence: o }) =>
        o.state === "missed" || (finished(o.state) && (o.minutesLate ?? 0) > graceMinutes),
    )
  )
    return "something_late";
  if (counted.length === 0) return "nothing_yet";
  if (counted.every((x) => finished(x.occurrence.state))) return "all_done";
  if (counted.some((x) => x.occurrence.state === "in_progress" || finished(x.occurrence.state)))
    return "in_progress";
  return "nothing_yet";
}
