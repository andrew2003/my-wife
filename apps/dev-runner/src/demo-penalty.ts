import type { PenaltyStore } from "@my-wife/rules";
import { DEMO_PAID_PENALTY_RECEIPT_ID } from "./demo-faults";

const DAY_MS = 86_400_000;
/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 3_600_000;
/** What the `Budget` artboard shows on its penalty tile. */
export const DEMO_PENALTY_VND = 50_000;

/**
 * The due date of the demo penalty: seven days after the Monday (UTC, as `budget` counts weeks)
 * of the week of `now`, which is 30 November on the canvas clock. The Home action item uses it too.
 */
export function demoPenaltyDueDate(now: Date): string {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const monday = midnight - ((now.getUTCDay() + 6) % 7) * DAY_MS;
  return new Date(monday + 7 * DAY_MS).toISOString().slice(0, 10);
}

/** The last second of the due day, local time, as the ledger and the action item carry it. */
export function demoPenaltyDueAt(now: Date): string {
  return new Date(
    Date.parse(demoPenaltyDueDate(now)) + DAY_MS - ZONE_OFFSET_MS - 1_000,
  ).toISOString();
}

/** Transfer codes of the two demo penalties: cycle 3, week 3, Entertainment; week 1, Eating out. */
export const DEMO_DUE_PENALTY_CODE = "MW-PH-C3W3-GT";
export const DEMO_PAID_PENALTY_CODE = "MW-PH-C3W1-AN";
export const DEMO_PAID_PENALTY_VND = 100_000;

/** Id of the unpaid demo penalty (its week is `demoDuePenaltyWeek`). */
export const demoDuePenaltyId = (now: Date) => `demo-penalty-${demoPenaltyDueDate(now)}`;
/** Id of the paid demo penalty of the week that starts on `weekFirstDay`. */
export const demoPaidPenaltyId = (weekFirstDay: string) => `demo-penalty-paid-${weekFirstDay}`;

/** The local Monday of the running week, as `YYYY-MM-DD`. */
function runningWeekFirstDay(now: Date): string {
  const day = Math.floor((now.getTime() + ZONE_OFFSET_MS) / DAY_MS) * DAY_MS;
  return new Date(day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
}

const dayShift = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** First day of week 02 - 08/11 (three weeks back): the week of the unpaid penalty. */
export const demoDuePenaltyWeek = (now: Date) => dayShift(runningWeekFirstDay(now), -21);
/** First day of week 19 - 25/10 (five weeks back): the week of the paid penalty. */
export const demoPaidPenaltyWeek = (now: Date) => dayShift(runningWeekFirstDay(now), -35);

/** The instant a local day ends, one second before midnight. */
const endOfLocalDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + DAY_MS - ZONE_OFFSET_MS - 1_000).toISOString();

/**
 * Puts the penalty of week 19 - 25/10 in the ledger as paid on 01/11 by a made-up receipt into
 * the penalty savings account, with the audit records of its life. A repeat changes nothing.
 */
export async function seedDemoPaidPenalty(deps: {
  store: PenaltyStore;
  userId: string;
  now: Date;
}): Promise<void> {
  const weekFirstDay = demoPaidPenaltyWeek(deps.now);
  const id = demoPaidPenaltyId(weekFirstDay);
  // The week closed on Sunday night; the payment was due a week later and came on 01/11.
  const issuedAt = new Date(
    Date.parse(`${dayShift(weekFirstDay, 7)}T00:00:00.000Z`) - ZONE_OFFSET_MS,
  ).toISOString();
  const paidAt = new Date(
    Date.parse(`${dayShift(weekFirstDay, 13)}T00:00:00.000Z`) + 10 * 3_600_000 - ZONE_OFFSET_MS,
  ).toISOString();
  const created = {
    id: `${id}-created`,
    penaltyId: id,
    action: "penalty.created" as const,
    at: issuedAt,
    detail: { amountVnd: DEMO_PAID_PENALTY_VND, dueDate: dayShift(weekFirstDay, 14) },
  };
  const inserted = await deps.store.insertOnce(
    deps.userId,
    {
      id,
      source: "monitoring",
      amountVnd: DEMO_PAID_PENALTY_VND,
      status: "due",
      dueDate: endOfLocalDay(dayShift(weekFirstDay, 14)),
      transferCode: DEMO_PAID_PENALTY_CODE,
      sourceKey: id,
      auditRefs: [created.id],
      issuedAt,
      contractId: null,
      weekFirstDay,
    },
    created,
  );
  if (!inserted) return;
  await deps.store.markPaid(
    deps.userId,
    id,
    {
      bankTransactionRef: "demo-penalty-payment-ref",
      transactionId: DEMO_PAID_PENALTY_RECEIPT_ID,
      amountVnd: DEMO_PAID_PENALTY_VND,
    },
    {
      id: `${id}-paid`,
      penaltyId: id,
      action: "penalty.paid",
      at: paidAt,
      detail: { transactionId: DEMO_PAID_PENALTY_RECEIPT_ID, amountVnd: DEMO_PAID_PENALTY_VND },
    },
  );
  await deps.store.markEventPublished(deps.userId, id, issuedAt);
  await deps.store.markPaidEventPublished(deps.userId, id, paidAt);
}

/** Puts one due penalty in the ledger; a repeat in the same week changes nothing. */
export function seedDemoPenalty(deps: { store: PenaltyStore; userId: string; now: Date }): void {
  const dueDate = demoPenaltyDueDate(deps.now);
  const id = demoDuePenaltyId(deps.now);
  const at = deps.now.toISOString();
  const audit = {
    id: `${id}-created`,
    penaltyId: id,
    action: "penalty.created" as const,
    at,
    detail: { amountVnd: DEMO_PENALTY_VND, dueDate },
  };
  deps.store.insertOnce(
    deps.userId,
    {
      id,
      source: "monitoring",
      amountVnd: DEMO_PENALTY_VND,
      status: "due",
      dueDate: demoPenaltyDueAt(deps.now),
      transferCode: DEMO_DUE_PENALTY_CODE,
      sourceKey: id,
      auditRefs: [audit.id],
      issuedAt: at,
      contractId: null,
      weekFirstDay: demoDuePenaltyWeek(deps.now),
    },
    audit,
  );
}
