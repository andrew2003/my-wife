import {
  SETTINGS,
  type BudgetCycle,
  type EventEnvelope,
  type SettingKey,
} from "@my-wife/contracts";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { placeDraftCategories } from "./account-changes";
import { currentWeekIndex } from "./cycle-week";
import { localDate, timeZoneFrom } from "./onboarding";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

export type NextDraftErrorCode = "budget.cycle_not_found" | "budget.next_cycle_too_early";

export type NextDraftResult =
  { ok: true; data: { cycle: BudgetCycle } } | { ok: false; error: { code: NextDraftErrorCode } };

/** Pure: the first day of the cycle after one that starts on `firstDay` and has `weeks` weeks. */
export function nextCycleFirstDay(firstDay: string, weeks: number): string {
  const start = Date.parse(`${firstDay}T00:00:00.000Z`);
  return new Date(start + weeks * WEEK_DAYS * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Pure: whether the user may draft the next cycle at `now` (spec 10 section 3). A `running`
 * cycle allows it from the start of its last week; a `closing` or `closed` cycle always does. A
 * `draft` or `awaiting_funds` cycle is not yet a cycle to follow.
 */
export function canDraftNextCycle(
  record: Pick<SampleBudgetRecord, "cycle">,
  now: Date,
  timeZone: string = SETTINGS["calendar.time_zone"].default,
): boolean {
  const { cycle } = record;
  if (cycle.state === "closing" || cycle.state === "closed") return true;
  if (cycle.state !== "running") return false;
  const started = localDate(now, timeZone) >= cycle.firstDay;
  return started && currentWeekIndex(cycle.firstDay, cycle.weeks, now, timeZone) === cycle.weeks;
}

export interface NextCycleDeps {
  store: SampleBudgetStore;
  now: () => Date;
  newId: () => string;
  publish: (event: EventEnvelope) => void | Promise<void>;
  /** Reads the user's settings; missing or invalid keys fall back to registry defaults. */
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
}

/**
 * Drafts the next cycle from the current plan (same plan and category amounts, new ids). The
 * draft can be edited and signed while the current cycle runs, but it never becomes
 * `awaiting_funds` before the current cycle is `closed` (guarded in the approver). A repeat call
 * returns the stored draft; `cycle.draft_created` is published once with a deterministic id and
 * retried when a publish failed.
 */
export function createNextCycleDrafter(deps: NextCycleDeps) {
  return async function draftNextCycle(input: { userId: string }): Promise<NextDraftResult> {
    const record = await deps.store.find(input.userId);
    if (!record) return { ok: false, error: { code: "budget.cycle_not_found" } };
    const at = deps.now();

    // A draft approved before its announcement went out is still announced, once.
    const owed = record.unpublishedDraft;
    if (owed) {
      await deps.publish({
        id: `draft-created-${owed.cycleId}`,
        type: "cycle.draft_created",
        occurredAt: at.toISOString(),
        userId: input.userId,
        schemaVersion: 1,
        payload: { cycleId: owed.cycleId, sequence: owed.sequence },
      } as EventEnvelope);
      await deps.store.clearUnpublishedDraft(input.userId, owed.cycleId);
    }

    let next = record.nextDraft;
    if (!next) {
      const settings = (await deps.readSettings?.(input.userId)) ?? {};
      if (!canDraftNextCycle(record, at, timeZoneFrom(settings))) {
        return { ok: false, error: { code: "budget.next_cycle_too_early" } };
      }
      const cycle: BudgetCycle = {
        id: deps.newId(),
        sequence: record.cycle.sequence + 1,
        weeks: record.cycle.weeks,
        firstDay: nextCycleFirstDay(record.cycle.firstDay, record.cycle.weeks),
        state: "draft",
        openedAt: null,
        closedAt: null,
        commitmentId: null,
      };
      const created = await deps.store.createNextDraft(
        input.userId,
        {
          cycle,
          // Accounts entered since the approval are used from this draft on.
          categories: placeDraftCategories(
            record.categories.map((c) => ({ ...c, id: deps.newId() })),
            record.accounts,
          ),
          ...(record.plan ? { plan: structuredClone(record.plan) } : {}),
          announced: false,
        },
        at,
      );
      next = created ?? (await deps.store.find(input.userId))?.nextDraft;
      if (!next) return { ok: false, error: { code: "budget.cycle_not_found" } };
    }

    if (!next.announced) {
      await deps.publish({
        id: `draft-created-${next.cycle.id}`,
        type: "cycle.draft_created",
        occurredAt: at.toISOString(),
        userId: input.userId,
        schemaVersion: 1,
        payload: { cycleId: next.cycle.id, sequence: next.cycle.sequence },
      } as EventEnvelope);
      await deps.store.markNextDraftAnnounced(input.userId);
    }
    return { ok: true, data: { cycle: { ...next.cycle } } };
  };
}
