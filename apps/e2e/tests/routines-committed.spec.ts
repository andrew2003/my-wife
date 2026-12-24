import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createUserSettingsReaders } from "@my-wife/rules";
import { SimClock } from "@my-wife/test-kit";
// The dev runner exports no package entry point; the scenario mounts it from its sources.
import { mountTrialJob, startAll } from "../../dev-runner/src/runner";
import { WebhookTelegramFake } from "../../../services/notify/test/helpers/telegram-webhook-fake";

/**
 * Scenario 4, committed routines (docs/spec/22-routines.md sections 1 and 7, acceptance 7 to 9)
 * on simulated time, two users in the default zone, Asia/Ho_Chi_Minh: one with a linked
 * (emulated) Telegram chat, one with none.
 *
 * Dinner (window 18:30 to 20:00) gets the button method, a grace of 30 minutes and its own fault
 * weight while it is at `track`, and is then raised to `commit`:
 *   - a missed check-in opens a `routine_missed` fault, a check-in in time opens none;
 *   - a lowering shows as pending, keeps the routine at `commit` and can be cancelled;
 *   - a lowering that is not cancelled applies from Monday 00:00 local, not before.
 *
 * A routine fault is silent only when its question reached a chat (docs/spec/12-rules.md,
 * ADR 0148): with a chat, silence carries the dinner weight; without one, the fault ends with
 * no points.
 *
 * The schedule, rules and notify services run through the dev runner. No event is bridged here:
 * the way from `routine.late_detected` to the fault, and from the fault to the question in the
 * chat, is the runner's own. The routine job runs every five
 * minutes of simulated time, so no day is skipped. The steps build on the previous ones.
 */
async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    throw new Error(`step failed: ${name}`, { cause: err });
  }
}

const USER = "0190a0a0-0000-7000-8000-0000000000f6";
const NO_CHAT_USER = "0190a0a0-0000-7000-8000-0000000000f7";
const CHAT = "6262";
const FIRST_DAY = "2026-12-07"; // a Monday
const MIN = 60_000;
const GRACE = 30;
/** Differs from the registry default, so the fault shows the weight set for dinner. */
const WEIGHT = 4;
/** An instant given as local date and time of the user. */
const local = (date: string, time: string) => new Date(`${date}T${time}:00+07:00`).toISOString();
const NEXT_WEEK = local("2026-12-14", "00:00");
const WEEK_AFTER = local("2026-12-21", "00:00");
const NO_CHAT_DAY = "2026-12-28"; // a Monday, after the first user's scenario
const MONDAY_QUESTION = `You missed a routine on ${FIRST_DAY} at 20:30. Tell me why on the fault card in the app.`;

type Fault = {
  id: string;
  type: string;
  status: string;
  outcome?: string | null;
  points: number;
  occurredAt: string;
  faultDeadline: string;
};
type Routine = {
  id: string;
  level: string;
  pendingChange: { to: string; effectiveFrom: string } | null;
};
// Responses are read untyped on purpose: the scenario checks the outcome, not the schema.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = { ok: boolean; data: Record<string, any> };

const clock = new SimClock(local(FIRST_DAY, "09:00"));
const events: EventEnvelope[] = [];
const telegram = new WebhookTelegramFake({ clock, token: "123456:fake" });
let runner: Awaited<ReturnType<typeof startAll>>;

/** Like the web app, a request without a body declares no content type. */
const send = (
  method: string,
  url: string,
  payload?: unknown,
  user = USER,
  headers: Record<string, string> = {},
) => {
  const bodyless = method === "GET" || method === "DELETE";
  return fetch(url, {
    method,
    headers: {
      "x-user-id": user,
      ...headers,
      ...(bodyless ? {} : { "content-type": "application/json" }),
    },
    ...(bodyless ? {} : { body: JSON.stringify(payload ?? {}) }),
  });
};

/** Links the user's Telegram bot the way setup does: token, `/start`, then the code. */
async function linkChat() {
  const { notify } = runner.urls;
  await data(
    await send("POST", `${notify}/channels/telegram`, {
      botToken: telegram.token,
      botUsername: "fake_bot",
    }),
  );
  telegram.injectText(CHAT, "/start");
  const res = await fetch(`${telegram.url}/bot${telegram.token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const updates = ((await res.json()) as { result: object[] }).result;
  const hook = new URL(telegram.webhookUrl!).pathname.replace("/api/notify", "");
  const taken = await send("POST", `${notify}${hook}`, updates.at(-1), USER, {
    "x-telegram-bot-api-secret-token": telegram.webhookSecretToken!,
  });
  expect(taken.ok, `webhook ${taken.status}`).toBe(true);
  await data(
    await send("POST", `${notify}/channels/telegram/confirm`, {
      code: /\b\d{6}\b/.exec(telegram.lastBotMessage(CHAT)!.text)![0],
    }),
  );
}

beforeAll(async () => {
  const config = loadConfig({
    SESSION_SECRET: "x".repeat(32),
    LOG_LEVEL: "silent",
    UI_LANGUAGE: "en",
  });
  await telegram.start();
  const now = () => clock.now();
  const publish = (e: EventEnvelope) => void events.push(e);
  // Identity's URL is read per request: the runner assigns it while the services start.
  const userSettings = createUserSettingsReaders({ identityUrl: () => runner.urls.identity });
  runner = await startAll(config, {
    ephemeralPorts: true,
    schedule: { now, readSettings: async () => ({}), publish },
    rules: { now, readWeekCalendar: userSettings.readWeekCalendar, publish },
    notify: { now, telegramBaseUrl: telegram.url },
  });
  await linkChat();
  // The rules job finalises faults past their deadline.
  mountTrialJob(runner, clock, 60 * MIN);
  clock.scheduleEvery(
    5 * MIN,
    async () => void (await send("POST", `${runner.urls.schedule}/jobs/routines`)),
  );
});
afterAll(async () => {
  await runner?.stop();
  await telegram.stop();
});

const data = async (res: Response) => {
  const body = (await res.json()) as Json;
  expect(body, `${res.url} ${res.status}`).toMatchObject({ ok: true });
  return body.data;
};
const at = (date: string, time: string) => clock.advanceTo(local(date, time));
const dinner = async (user = USER) => {
  const { routines } = await data(
    await send("GET", `${runner.urls.schedule}/routines`, undefined, user),
  );
  return (routines as Routine[]).find((r) => r.id === "dinner")!;
};
/** Changes dinner's level the way the Routines screen does. */
const setLevel = async (from: string, to: string, user = USER) =>
  (
    await data(
      await send(
        "POST",
        `${runner.urls.schedule}/routines/level-changes`,
        { routineId: "dinner", from, to },
        user,
      ),
    )
  ).change;
const cancelChange = () => send("DELETE", `${runner.urls.schedule}/routines/level-changes/dinner`);
const faults = async (user = USER) =>
  (await data(await send("GET", `${runner.urls.rules}/faults?limit=50`, undefined, user)))
    .faults as Fault[];
/** The local days that have a fault, oldest first (20:30 local is the same day in UTC). */
const faultDays = async () => (await faults()).map((f) => f.occurredAt.slice(0, 10)).sort();
const lateEvents = (user = USER) =>
  events.filter((e) => e.type === "routine.late_detected" && e.userId === user);
/** The questions about a missed routine that reached the chat, after the link code. */
const questions = () =>
  telegram.botMessages(CHAT).filter((m) => m.text.startsWith("You missed a routine"));
const december = (...days: number[]) => days.map((d) => `2026-12-${String(d).padStart(2, "0")}`);

it("routines: a committed routine opens a fault, and lowering it waits and can be cancelled", async () => {
  await step(
    "dinner gets its own settings, then raising it to commit applies at once",
    async () => {
      await data(
        await send("POST", `${runner.urls.schedule}/weeks`, {
          firstDay: FIRST_DAY,
        }),
      );
      expect(await dinner()).toMatchObject({ level: "track", pendingChange: null });
      await data(
        await send("PUT", `${runner.urls.schedule}/routines/dinner`, {
          commit: { method: "button", graceMinutes: GRACE, faultWeight: WEIGHT },
        }),
      );
      expect(await dinner()).toMatchObject({
        level: "track",
        commit: { method: "button", graceMinutes: GRACE, faultWeight: WEIGHT },
      });
      expect(await setLevel("track", "commit")).toMatchObject({
        from: "track",
        to: "commit",
        effectiveFrom: clock.now().toISOString(),
      });
      expect(await dinner()).toMatchObject({
        level: "commit",
        commit: { method: "button", graceMinutes: GRACE, faultWeight: WEIGHT },
      });
    },
  );

  await step("Monday: a missed check-in opens a fault once the grace has passed", async () => {
    await at(FIRST_DAY, "20:30");
    expect(lateEvents()).toEqual([]);
    expect(await faults()).toEqual([]);
    await at(FIRST_DAY, "20:35");
    expect(lateEvents()).toHaveLength(1);
    expect(lateEvents()[0]!.payload).toMatchObject({
      routine: "meal",
      faultType: "routine_missed",
      occurredAt: local(FIRST_DAY, "20:30"),
      weight: WEIGHT,
    });
    expect(await faults()).toEqual([
      expect.objectContaining({
        type: "routine_missed",
        status: "pending_reason",
        points: 0,
        occurredAt: local(FIRST_DAY, "20:30"),
      }),
    ]);
  });

  await step("the question reaches the chat, and silence records the dinner weight", async () => {
    expect(questions()).toEqual([]);
    await at(FIRST_DAY, "21:00");
    expect(questions().map((m) => [m.text, m.sentAt])).toEqual([
      [MONDAY_QUESTION, Date.parse(local(FIRST_DAY, "21:00"))],
    ]);
    await at(FIRST_DAY, "22:00");
    expect(await faults()).toEqual([
      expect.objectContaining({ status: "recorded", points: WEIGHT }),
    ]);
    expect(questions()).toHaveLength(1);
  });

  await step("Tuesday: a check-in in time opens no fault", async () => {
    await at("2026-12-08", "19:00");
    const res = await send("POST", `${runner.urls.schedule}/routines/checkins`, {
      routineId: "dinner",
    });
    expect(await data(res)).toMatchObject({ recorded: true });
    await at("2026-12-08", "23:00");
    expect(await faultDays()).toEqual(december(7));
  });

  await step("Wednesday: a lowering is pending and dinner stays committed", async () => {
    await at("2026-12-09", "09:00");
    expect(await setLevel("commit", "track")).toMatchObject({
      from: "commit",
      to: "track",
      effectiveFrom: NEXT_WEEK,
    });
    expect(await dinner()).toMatchObject({
      level: "commit",
      pendingChange: { to: "track", effectiveFrom: NEXT_WEEK },
    });
    // The pending change does not avoid tonight's fault.
    await at("2026-12-09", "20:35");
    expect(await faultDays()).toEqual(december(7, 9));
  });

  await step("Thursday: cancelling removes the pending change", async () => {
    await at("2026-12-10", "09:00");
    expect(await data(await cancelChange())).toMatchObject({ cancelled: true });
    expect(await dinner()).toMatchObject({ level: "commit", pendingChange: null });
    const again = await cancelChange();
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ error: { code: "schedule.no_pending_change" } });
  });

  await step("the cancelled lowering does not apply the next week", async () => {
    await at("2026-12-14", "20:35");
    expect(await dinner()).toMatchObject({ level: "commit", pendingChange: null });
    expect(await faultDays()).toEqual(december(7, 9, 10, 11, 12, 13, 14));
  });

  await step("a kept lowering holds until the week ends, Sunday included", async () => {
    await at("2026-12-15", "09:00");
    expect(await setLevel("commit", "track")).toMatchObject({ effectiveFrom: WEEK_AFTER });
    await at("2026-12-20", "23:55");
    expect(await dinner()).toMatchObject({
      level: "commit",
      pendingChange: { to: "track", effectiveFrom: WEEK_AFTER },
    });
    expect(await faultDays()).toEqual(december(7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20));
  });

  await step("it applies from the next week: a missed dinner opens no fault", async () => {
    await at("2026-12-21", "23:00");
    expect(await dinner()).toMatchObject({ level: "track", pendingChange: null });
    expect(await faultDays()).toEqual(december(7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20));
    expect(lateEvents()).toHaveLength(13);
  });

  await step("an unanswered fault ends final with the weight set for dinner", async () => {
    const monday = (await faults()).find((f) => f.occurredAt === local(FIRST_DAY, "20:30"))!;
    expect(Date.parse(monday.faultDeadline)).toBeLessThan(clock.now().getTime());
    expect(monday).toMatchObject({ status: "final", outcome: "kept", points: WEIGHT });
    // One question for each of the 13 faults, none repeated.
    expect(questions()).toHaveLength(13);
  });
});

it("routines: without a linked chat nobody was asked, so the fault ends with no points", async () => {
  const askedBefore = questions().length;

  await step("a committed dinner is missed and opens a fault", async () => {
    await at(NO_CHAT_DAY, "09:00");
    const { schedule } = runner.urls;
    await data(await send("POST", `${schedule}/weeks`, { firstDay: NO_CHAT_DAY }, NO_CHAT_USER));
    await data(
      await send(
        "PUT",
        `${schedule}/routines/dinner`,
        { commit: { method: "button", graceMinutes: GRACE, faultWeight: WEIGHT } },
        NO_CHAT_USER,
      ),
    );
    await setLevel("track", "commit", NO_CHAT_USER);
    expect(await dinner(NO_CHAT_USER)).toMatchObject({ level: "commit" });
    await at(NO_CHAT_DAY, "20:35");
    expect(lateEvents(NO_CHAT_USER)).toHaveLength(1);
    expect(lateEvents(NO_CHAT_USER)[0]!.payload).toMatchObject({ weight: WEIGHT });
  });

  await step("the question is only listed in Messages, and silence records nothing", async () => {
    await at(NO_CHAT_DAY, "22:00");
    const [fault, ...others] = await faults(NO_CHAT_USER);
    expect(others).toEqual([]);
    expect(fault).toMatchObject({ status: "pending_reason", points: 0 });
    const inbox = await data(
      await send("GET", `${runner.urls.notify}/inbox?limit=20`, undefined, NO_CHAT_USER),
    );
    expect(JSON.stringify(inbox)).toContain(`fault-question-${fault!.id}`);
  });

  await step("the deadline passes: final, with no points", async () => {
    const [{ id, faultDeadline }] = (await faults(NO_CHAT_USER)) as [Fault];
    await clock.advanceTo(new Date(Date.parse(faultDeadline) + 60 * MIN).toISOString());
    expect((await faults(NO_CHAT_USER)).find((f) => f.id === id)).toMatchObject({
      status: "final",
      outcome: "kept",
      points: 0,
    });
    // The other user's chat still gets meal reminders, but no question.
    expect(questions()).toHaveLength(askedBefore);
  });
});
