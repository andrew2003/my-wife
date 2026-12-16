import type { ActionItemReport } from "@my-wife/contracts";
import type { buildDayBlocks } from "./day-blocks";
import type { PlanTask } from "./plan";

/** A task block of today that is over (or given up) while its task still waits for the user. */
export function lateTaskItems(
  blocks: ReturnType<typeof buildDayBlocks>,
  tasks: PlanTask[],
  now: Date,
): ActionItemReport[] {
  return blocks.flatMap((block): ActionItemReport[] => {
    const { id, state, endsAt, minutesLate, routine } = block.occurrence;
    const task = tasks.find((t) => t.id === id);
    if (routine || !task || task.state === "cancelled" || task.state === "carried") return [];
    const over = now.getTime() >= Date.parse(endsAt);
    if (state !== "missed" && !(state === "in_progress" && over)) return [];
    const title: ActionItemReport["title"] =
      minutesLate !== null && minutesLate > 0
        ? { key: "schedule.action.task_late", params: { task: task.title, minutes: minutesLate } }
        : { key: "schedule.action.task_missed", params: { task: task.title } };
    return [
      {
        kind: "task_late",
        ownerService: "schedule",
        ref: task.id,
        title,
        // Given up early, the block is not over yet: the report time stands in.
        openedAt: over ? endsAt : now.toISOString(),
        dueAt: null,
        link: "/schedule",
      },
    ];
  });
}

/** Sends the complete set of `schedule` action items of one user to `notify`. */
export function createActionItemPublisher(
  notifyUrl: string | (() => string),
  send: typeof fetch = fetch,
): (userId: string, items: ActionItemReport[]) => Promise<void> {
  return async (userId, items) => {
    const base = typeof notifyUrl === "function" ? notifyUrl() : notifyUrl;
    const res = await send(`${base}/action-items`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-user-id": userId },
      body: JSON.stringify({ ownerService: "schedule", items }),
    });
    if (!res.ok) throw new Error(`notify rejected the action items: ${res.status}`);
  };
}
