/** A carry-over question stays answerable in chat after its expiry; schedule decides (#1818). */
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { EVENT_SCHEMA_VERSION, type EventEnvelope } from "@my-wife/contracts";
import { SimClock } from "@my-wife/test-kit";
import type { PublishedEvent } from "../src/channels/channel-service";
import { createApp } from "../src/index";
import { optionLabel, renderMessage } from "../src/i18n";
import { InMemoryQuestionStore, QuestionService } from "../src/questions/question-service";

const ASKED = "2026-11-23T17:00:00.000Z";
const ENDS = "2026-11-24T17:00:00.000Z";
const LATE = "2026-11-24T19:00:00.000Z";

const ask = (type: string, kind: string): EventEnvelope =>
  ({
    id: "evt-1",
    type,
    occurredAt: ASKED,
    userId: "u1",
    schemaVersion: EVENT_SCHEMA_VERSION,
    payload: {
      questionId: "q1",
      kind,
      subjectRef: "task:t1",
      options: [{ value: "skip", labelKey: "schedule.carry_over.option.skip" }],
      expiresAt: ENDS,
      params: {},
    },
  }) as EventEnvelope;

async function setup(type: string, kind: string) {
  const clock = new SimClock(ASKED);
  const events: PublishedEvent[] = [];
  const questions = new QuestionService({
    store: new InMemoryQuestionStore(),
    clock,
    defaultLocale: "en",
    publish: async (e) => void events.push(e),
    deliver: async () => undefined,
  });
  await questions.handleEvent(ask(type, kind));
  const replies = () => events.filter((e) => e.name === "notify.reply_received");
  return { clock, questions, replies };
}

describe("a late carry-over answer", () => {
  it.each([false, true])("is passed on from chat (swept first: %s)", async (swept) => {
    const t = await setup("ask.carry_over", "carry_over");
    await t.clock.advanceTo(LATE);
    if (swept) await t.questions.expireDue();

    expect(await t.questions.answer("u1", "q1", "skip", "chat", LATE)).toBe(true);
    expect(await t.questions.answer("u1", "q1", "skip", "chat", LATE)).toBe(false);

    expect(t.replies()).toHaveLength(1);
    expect(t.replies()[0]!.payload).toMatchObject({ value: "skip", answeredAt: LATE });
  });

  it("stays refused from the web, which hides the buttons", async () => {
    const t = await setup("ask.carry_over", "carry_over");
    await t.clock.advanceTo(LATE);
    expect(await t.questions.answer("u1", "q1", "skip", "web")).toBe(false);
  });

  it("does not open other questions", async () => {
    const t = await setup("ask.budget_category", "budget_category");
    await t.clock.advanceTo(LATE);
    await t.questions.expireDue();
    expect(await t.questions.answer("u1", "q1", "skip", "chat", LATE)).toBe(false);
  });
});

describe("carry-over texts", () => {
  it.each(["vi", "en"] as const)("has %s words for every button and outcome", (locale) => {
    for (const value of ["roll_forward", "lower_priority", "skip"]) {
      const labelKey = `schedule.carry_over.option.${value}`;
      expect(optionLabel({ labelKey }, locale)).not.toBe(labelKey);
    }
    for (const outcome of ["applied", "not_applied"]) {
      const key = `schedule.carry_over.answer.${outcome}`;
      expect(renderMessage({ key, params: { title: "A" } }, locale)).not.toBe(key);
    }
  });
});

describe("the thread of a carry-over answer", () => {
  const H = { "x-user-id": "u1" };

  it("leaves the confirmation to schedule and lists it with the tasks", async () => {
    const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
    const app = await createApp(config, {
      now: () => new Date(ASKED),
      publish: async () => undefined,
    });
    const thread = async () =>
      (await app.inject({ method: "GET", url: "/inbox", headers: H })).json().data.items as {
        messageKey: string;
        topic: string;
      }[];
    await app.onAsk(ask("ask.carry_over", "carry_over"));
    await app.inject({
      method: "POST",
      url: "/questions/answer",
      headers: H,
      payload: { questionId: "q1", value: "skip" },
    });
    expect((await thread()).map((i) => i.messageKey)).not.toContain(
      "notify.thread.answer_confirmed",
    );

    await app.inject({
      method: "POST",
      url: "/internal/routine/replies",
      headers: H,
      payload: {
        id: "carry-reply-q1",
        message: { key: "schedule.carry_over.answer.applied", params: { title: "A" } },
      },
    });

    expect(await thread()).toContainEqual(expect.objectContaining({ topic: "task" }));
    expect((await thread()).filter((i) => i.topic === "routine")).toEqual([]);
  });
});
