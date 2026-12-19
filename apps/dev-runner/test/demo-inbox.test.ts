import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore, MemoryWeeklyMenuStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import { InboxResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { MemoryIngestStore } from "@my-wife/ingest";
import { InMemoryInbox } from "@my-wife/notify";
import {
  createMemoryLedgerStore,
  createMemoryPlanStore,
  createMemoryRoutineStore,
  createMemorySessionStore,
  createMemoryWakeStore,
  createTimetableRows,
  type ScheduleDemoStores,
} from "@my-wife/schedule";
import {
  createDemoNotifyClock,
  narrowDemoQuestion,
  readLateTaskName,
  seedDemoInbox,
} from "../src/demo-inbox";
import { seedDemoData } from "../src/demo-data";
import { DEMO_USER_ID } from "../src/demo-state";
import { startAll, type Runner } from "../src/runner";

/** Saturday 2026-11-28 09:35 in Asia/Ho_Chi_Minh. */
const NOW = new Date("2026-11-28T02:35:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

type Item = ReturnType<typeof parse>[number];
const parse = (body: unknown) => {
  const parsed = InboxResponseSchema.parse(body);
  return parsed.ok ? parsed.data.items : [];
};

describe("demo messages of the Inbox artboard (B-109)", () => {
  let runner: Runner;
  let items: Item[];

  beforeAll(async () => {
    const schedule: ScheduleDemoStores = {
      sessions: createMemorySessionStore(),
      wake: createMemoryWakeStore(),
      routines: createMemoryRoutineStore(),
      ledger: createMemoryLedgerStore(),
      timetableRows: createTimetableRows(),
    };
    const asks: EventEnvelope[] = [];
    await seedDemoData({
      userId: DEMO_USER_ID,
      now: () => NOW,
      locale: "vi",
      budget: { store: new MemorySampleBudgetStore(), menus: new MemoryWeeklyMenuStore() },
      planStore: createMemoryPlanStore(),
      receipts: new MemoryIngestStore(),
      schedule,
      publish: (event) => {
        if (event.type.startsWith("ask.")) asks.push(event);
      },
    });
    const inbox = new InMemoryInbox();
    const clock = createDemoNotifyClock(() => NOW);
    runner = await startAll(config, {
      ephemeralPorts: true,
      notify: { inbox, now: clock.now },
    });
    // The question is stamped with the time of the unknown expense, not with the start time.
    for (const event of asks)
      await clock.at(new Date("2026-11-28T01:05:00.000Z"), () =>
        runner.publish(narrowDemoQuestion(event)),
      );
    await fetch(`${runner.urls.notify}/action-items`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-user-id": DEMO_USER_ID },
      body: JSON.stringify({
        ownerService: "schedule",
        items: [
          {
            kind: "task_late",
            ownerService: "schedule",
            ref: "demo-late",
            title: {
              key: "schedule.action.task_late",
              params: { task: "Xem lại kế hoạch tuần", minutes: 20 },
            },
            openedAt: "2026-11-28T01:50:00.000Z",
            dueAt: null,
            link: "/schedule",
          },
        ],
      }),
    });
    await seedDemoInbox({
      inbox,
      userId: DEMO_USER_ID,
      now: NOW,
      locale: "vi",
      lateTask: await readLateTaskName(runner.urls.notify, DEMO_USER_ID),
    });
    const res = await fetch(`${runner.urls.notify}/inbox?limit=50`, {
      headers: { "x-user-id": DEMO_USER_ID },
    });
    items = parse(await res.json());
  });

  afterAll(async () => {
    await runner?.stop();
  });

  it("holds the five drawn messages, newest first, with their times", () => {
    const rows = items.map((i) => [i.createdAt, i.class, i.topic].join(" "));
    expect(rows.slice(0, 1)).toEqual(["2026-11-28T01:50:00.000Z timed task"]);
    expect(rows.slice(1, 3).sort()).toEqual([
      "2026-11-28T01:05:00.000Z question money",
      "2026-11-28T01:05:00.000Z reply money",
    ]);
    expect(rows.slice(3)).toEqual([
      "2026-11-28T00:00:00.000Z digest task",
      "2026-11-27T23:32:00.000Z urgent routine",
    ]);
  });

  it("carries the artboard values", () => {
    const byClass = (cls: string) => items.filter((i) => i.class === cls);
    expect(byClass("urgent")[0]).toMatchObject({
      messageKey: "notify.demo.wake_up",
      params: { occurredAt: "2026-11-27T23:31:00.000Z" },
    });
    expect(byClass("digest")[0]).toMatchObject({
      messageKey: "notify.digest.morning",
      digestKind: "morning",
      params: { count: 6, amountVnd: 2_240_000, occurredAt: "2026-11-28T02:00:00.000Z" },
    });
    expect(byClass("timed")[0]).toMatchObject({
      messageKey: "notify.demo.task_late",
      params: { task: "Xem lại kế hoạch tuần", minutes: 20 },
    });
    expect(items.find((i) => i.author === "user")).toMatchObject({
      text: "Em ơi, anh vừa chuyển 40k mà quên ghi mã.",
      origin: "web",
    });
  });

  it("offers the three categories on the open question", () => {
    const question = items.find((i) => i.class === "question")!;
    expect(question.question?.state).toBe("delivered_inbox_only");
    expect(question.question?.options.map((o) => o.label)).toEqual([
      "Ăn uống",
      "Đi lại",
      "Ăn ngoài, cà phê",
    ]);
  });

  it("marks every bot message as delivered to Telegram", () => {
    const bot = items.filter((i) => i.author === "bot");
    expect(bot).toHaveLength(4);
    expect(bot.map((i) => i.delivery)).toEqual(Array(4).fill("telegram"));
  });
});

describe("demo messages when no task is late yet (#1341)", () => {
  let runner: Runner;

  afterAll(async () => {
    await runner?.stop();
  });

  it("leaves the late-task message out instead of failing", async () => {
    const inbox = new InMemoryInbox();
    runner = await startAll(config, { ephemeralPorts: true, notify: { inbox, now: () => NOW } });
    const lateTask = await readLateTaskName(runner.urls.notify, DEMO_USER_ID);
    expect(lateTask).toBeUndefined();
    await seedDemoInbox({ inbox, userId: DEMO_USER_ID, now: NOW, locale: "vi", lateTask });
    const ids = (await inbox.list(DEMO_USER_ID)).map((entry) => entry.message.id).sort();
    expect(ids).toEqual([
      "demo-inbox-morning-digest",
      "demo-inbox-user-message",
      "demo-inbox-wake-up",
    ]);
  });
});
