/**
 * Moves a cycle whose end has passed to `closing` and closes it, without a manual call (spec 10
 * section 3). Every step is stored once and every event has a deterministic id, so a run may be
 * repeated after a failed publish or a restart. Time is a parameter.
 */
import { SETTINGS, type EventEnvelope, type SettingKey } from "@my-wife/contracts";
import { localDayEnd } from "./cycle-week";
import { canBeAllocated } from "./deadline-allocation";
import { timeZoneFrom, type SampleBudgetRecord, type SampleBudgetStore } from "./onboarding";
import { createWeekClosedHandler } from "./overspend";
import { createCycleCloser } from "./surplus";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Pure: the instant the cycle is over: the last week has ended in the user's time zone and the
 * UTC boundary at which `schedule` closes it has passed. A closed last week keeps the end fixed
 * for its close.
 */
export function cycleEndsAt(
  record: Pick<SampleBudgetRecord, "cycle" | "closedWeeks">,
  timeZone: string = SETTINGS["calendar.time_zone"].default,
): Date {
  const { id, firstDay, weeks } = record.cycle;
  const dayAfter = addDays(firstDay, weeks * WEEK_DAYS);
  const stored = record.closedWeeks.find((w) => w.cycleId === id && w.weekIndex === weeks)?.endsAt;
  const local = stored
    ? Date.parse(stored)
    : localDayEnd(addDays(dayAfter, -1), timeZone).getTime() + 1;
  return new Date(Math.max(local, Date.parse(`${dayAfter}T00:00:00.000Z`)));
}

/** Pure: the weeks of the current cycle that are not closed or still owe an event. */
function unsettledWeeks(record: SampleBudgetRecord): number[] {
  const { id, weeks } = record.cycle;
  return Array.from({ length: weeks }, (_, i) => i + 1).filter(
    (week) =>
      !record.closedWeeks.some((w) => w.cycleId === id && w.weekIndex === week) ||
      record.overspends.some((o) => o.cycleId === id && o.weekIndex === week && !o.announced) ||
      record.exceptionClaims.some(
        (c) =>
          c.cycleId === id &&
          c.weekIndex === week &&
          c.state === "applied" &&
          c.fundedVnd > 0 &&
          !c.announced,
      ),
  );
}

export interface DueCycleClosesDeps {
  store: SampleBudgetStore;
  publish: (event: EventEnvelope) => void | Promise<void>;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  newId?: () => string;
  /** A user whose cycle could not be moved on; the next run tries again. */
  onError?: (err: unknown) => void;
}

export function createDueCycleCloses(deps: DueCycleClosesDeps) {
  const moveOn = async (userId: string, now: Date) => {
    const clock = () => now;
    let record = await deps.store.find(userId);
    if (!record) return;
    const { id: cycleId, firstDay } = record.cycle;

    if (record.cycle.state === "running") {
      const settings = (await deps.readSettings?.(userId)) ?? {};
      const endsAt = cycleEndsAt(record, timeZoneFrom(settings));
      if (now < endsAt) return;
      // Spec 10 section 3: reconciliation of the cycle first. Spending after its end does not
      // hold it back, or daily new expenses would keep it running for ever.
      const waiting = record.anomalies.some(
        (a) =>
          a.cycleId === cycleId &&
          a.state === "open" &&
          Date.parse(a.receipt.occurredAt) < endsAt.getTime(),
      );
      if (waiting) return;
      // Weeks `schedule` did not close (or whose events are owed) are closed here, in order.
      const closeWeek = createWeekClosedHandler({
        ...deps,
        now: clock,
        writeOffAsOfWeekEnd: true,
      });
      for (const weekIndex of unsettledWeeks(record)) {
        const id = `cycle-end-week-${cycleId}-${weekIndex}`;
        await closeWeek({
          id,
          type: "week.closed",
          occurredAt: now.toISOString(),
          userId,
          schemaVersion: 1,
          payload: {
            weekId: id,
            firstDay: addDays(firstDay, (weekIndex - 1) * WEEK_DAYS),
            weekIndexInCycle: weekIndex,
          },
        } as EventEnvelope);
      }
      record = await deps.store.find(userId);
      // Another delivery may still hold a claim on an event; wait until all are out.
      if (!record || record.cycle.id !== cycleId || unsettledWeeks(record).length > 0) return;
      await deps.store.startCycleClosing(userId, cycleId, now);
      record = await deps.store.find(userId);
    }
    if (!record) return;

    const closing = record.cycleClosing;
    if (closing && !closing.announced) {
      await deps.publish({
        id: `cycle-closing-${closing.cycleId}`,
        type: "cycle.closing",
        occurredAt: now.toISOString(),
        userId,
        schemaVersion: 1,
        payload: { cycleId: closing.cycleId },
      } as EventEnvelope);
      await deps.store.markCycleClosingAnnounced(userId);
    }
    // An open unknown expense stays answerable until its deadline books it (spec 10 section 7).
    // A late bank mail can open another one while closing (MW-444, MW-446). Each has its own
    // deadline and only purchases made before the cycle ended open one, so this ends.
    // So does cash or a foreign card payment with no category: the split would miss it (MW-448).
    const current = record;
    const open =
      record.anomalies.some((a) => a.cycleId === cycleId && a.state === "open") ||
      record.transactions.some((t) => t.cycleId === cycleId && canBeAllocated(current, t));
    if (record.cycle.state === "closing" && open) return;
    // Closes a `closing` cycle and sends what an earlier close still owes.
    await createCycleCloser({ ...deps, now: clock })(userId);
  };

  return async (now: Date): Promise<void> => {
    for (const userId of await deps.store.listCycleCloseUsers()) {
      try {
        await moveOn(userId, now);
      } catch (err) {
        deps.onError?.(err);
      }
    }
  };
}
