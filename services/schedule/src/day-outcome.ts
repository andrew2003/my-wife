import type { BlockState } from "./day-blocks";

export type DayOutcome = "all_done" | "something_late" | "in_progress" | "nothing_yet";

export interface OutcomeBlock {
  occurrence: { state: BlockState; minutesLate: number | null };
  /** A routine block judged by its own grace; absent blocks are judged by `graceMinutes`. */
  late?: boolean;
}

/**
 * Pure: the outcome of one day from the states of its blocks (hard facts only).
 * A missed block, or one that started or was checked in more than `graceMinutes` after its
 * start, makes the day late; a routine block says itself whether it is late (`late`), and one
 * missed by the clock but still within its grace is in progress. Otherwise a running block, or a mix of finished and not yet
 * started blocks, is in progress. Leave blocks are neutral. Nothing counted means nothing yet.
 */
export function deriveDayOutcome(blocks: OutcomeBlock[], graceMinutes: number): DayOutcome {
  const counted = blocks.filter(
    (x) => x.occurrence.state !== "leave_granted" && x.occurrence.state !== "leave_requested",
  );
  const finished = (s: BlockState) => s === "done" || s === "finished_early";
  const isLate = ({ occurrence: o, late }: OutcomeBlock) =>
    late ?? (o.state === "missed" || (finished(o.state) && (o.minutesLate ?? 0) > graceMinutes));
  if (counted.some(isLate)) return "something_late";
  if (counted.length === 0) return "nothing_yet";
  if (counted.every((x) => finished(x.occurrence.state))) return "all_done";
  const started = (s: BlockState) => s === "in_progress" || s === "missed" || finished(s);
  // A missed block reaching this point is still within its routine grace.
  if (counted.some((x) => started(x.occurrence.state))) return "in_progress";
  return "nothing_yet";
}
