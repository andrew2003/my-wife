import type { ActionItemReport, ServiceName } from "@my-wife/contracts";
import type { CalendarCoordinator } from "@my-wife/sync";
import { DEMO_PENALTY_VND, demoPenaltyDueAt, demoPenaltyDueDate } from "./demo-penalty";
import type { Runner } from "./runner";

const DAY_MS = 86_400_000;
/** The demo user keeps the default zone, Asia/Ho_Chi_Minh, which has no daylight saving. */
const ZONE_OFFSET_MS = 7 * 3_600_000;

export interface DemoActionItemDeps {
  runner: Runner;
  calendar: CalendarCoordinator;
  userId: string;
  /** The simulated time; every date below is relative to it. */
  now: Date;
}

/**
 * The open items of the Dashboard and Notifications artboards (opened times of Q-BK option A). The late task and the unconnected calendar come
 * from their producers; the other services do not publish yet, so their items are written here.
 */
export async function seedDemoActionItems(deps: DemoActionItemDeps): Promise<void> {
  const local = new Date(deps.now.getTime() + ZONE_OFFSET_MS);
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const date = (days: number) => new Date(today + days * DAY_MS).toISOString().slice(0, 10);
  /** A local wall-clock time `days` from today; never later than now. */
  const at = (days: number, hour: number, minute = 0) => {
    const instant = today + days * DAY_MS + (hour * 60 + minute) * 60_000 - ZONE_OFFSET_MS;
    return new Date(Math.min(instant, deps.now.getTime())).toISOString();
  };
  const monday = -((new Date(today).getUTCDay() + 6) % 7);
  const dueDate = demoPenaltyDueDate(deps.now);

  const put = async (ownerService: ServiceName, items: ActionItemReport[]) => {
    const res = await fetch(`${deps.runner.urls.notify}/action-items`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-user-id": deps.userId },
      body: JSON.stringify({ ownerService, items }),
    });
    if (!res.ok) throw new Error(`notify rejected the demo action items: ${res.status}`);
  };

  await put("budget", [
    {
      kind: "transaction_unassigned",
      ownerService: "budget",
      ref: "demo-unassigned",
      title: { key: "budget.action.transaction_unassigned", params: { amountVnd: 40_000 } },
      openedAt: at(0, 8, 2),
      dueAt: null,
      link: "/anomalies",
    },
    {
      kind: "commitment_unsigned",
      ownerService: "budget",
      ref: "demo-next-cycle",
      title: {
        key: "budget.action.commitment_unsigned",
        // The cycle after the running one: four weeks from the Monday three weeks ahead.
        params: { fromDate: date(monday + 21), toDate: date(monday + 48) },
      },
      openedAt: at(-2, 21, 10),
      dueAt: null,
      link: "/budget/sheet",
    },
  ]);
  await put("rules", [
    {
      kind: "penalty_due",
      ownerService: "rules",
      ref: "demo-penalty",
      title: {
        key: "rules.action.penalty_due",
        params: { amountVnd: DEMO_PENALTY_VND, dueDate },
      },
      openedAt: at(-5, 0),
      // The last second of the due day, local time.
      dueAt: demoPenaltyDueAt(deps.now),
      link: "/penalties",
    },
  ]);
  await put("identity", [
    {
      kind: "setup_incomplete",
      ownerService: "identity",
      ref: "demo-setup-questions",
      title: { key: "identity.action.setup_questions", params: {} },
      openedAt: at(-12, 9),
      dueAt: null,
      link: "/settings",
    },
  ]);
  const calendarItems = await deps.calendar.openActionItems(deps.userId);
  await put(
    "sync",
    calendarItems.map((item) => ({ ...item, openedAt: at(-8, 20) })),
  );
  await deps.runner.runActionItemJob(deps.now);

  // The bot messaged about two items on its own; the other four wait for the next digest.
  const view = await fetch(`${deps.runner.urls.notify}/action-items`, {
    headers: { "x-user-id": deps.userId },
  });
  const body = (await view.json()) as { data?: { items: ActionItemReport[] } };
  const find = (kind: ActionItemReport["kind"]) =>
    body.data?.items.find((item) => item.kind === kind);
  const messaged: [ActionItemReport["kind"], string][] = [
    ["transaction_unassigned", at(0, 8, 5)],
    ["task_late", at(0, 8, 50)],
  ];
  for (const [kind, time] of messaged) {
    const item = find(kind);
    if (!item) continue;
    await deps.runner.markActionItemMessaged(
      deps.userId,
      { ownerService: item.ownerService, kind, ref: item.ref },
      new Date(time),
    );
  }
}
