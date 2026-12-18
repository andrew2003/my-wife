import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { AnswerQuestionResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryQuestionStore } from "../src/questions/question-service";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "demo-user";
const QID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-01T00:00:00.000Z");

async function setup(state: "delivered" | "delivered_inbox_only" | "cancelled" = "delivered") {
  const questionStore = new InMemoryQuestionStore();
  await questionStore.create({
    userId: USER,
    question: {
      id: QID,
      sourceService: "budget",
      kind: "budget_category",
      options: [
        { value: "food", labelKey: "Food" },
        { value: "fun", labelKey: "Fun" },
      ],
      expiresAt: "2026-12-02T00:00:00.000Z",
      state,
    },
  });
  const published: EventEnvelope[] = [];
  const app = createApp(config, {
    questionStore,
    now: () => NOW,
    publish: async (e) => {
      published.push(e);
    },
  });
  return { app, published, questionStore };
}

type App = Awaited<ReturnType<typeof setup>>["app"];
const post = (app: App, body: unknown, user: string | null = USER) =>
  app.inject({
    method: "POST",
    url: "/questions/answer",
    headers: user ? { "x-user-id": user } : {},
    payload: body as object,
  });

describe("POST /questions/answer", () => {
  it("requires the forwarded user id", async () => {
    const { app } = await setup();
    expect((await post(app, { questionId: QID, value: "food" }, null)).statusCode).toBe(401);
  });

  it("rejects a malformed body", async () => {
    const { app } = await setup();
    expect((await post(app, { value: "food" })).statusCode).toBe(400);
  });

  it("accepts the first answer, announces it and closes the question", async () => {
    const { app, published, questionStore } = await setup();
    const res = await post(app, { questionId: QID, value: "food" });
    expect(res.statusCode).toBe(200);
    const body = AnswerQuestionResponseSchema.parse(res.json());
    expect(body).toEqual({ ok: true, data: { state: "answered", accepted: true } });
    expect(published).toHaveLength(1);
    expect(published[0]!.type).toBe("notify.reply_received");
    expect(published[0]!.userId).toBe(USER);
    expect(published[0]!.payload).toMatchObject({ questionId: QID, value: "food", via: "web" });
    expect((await questionStore.get(QID))!.question.state).toBe("answered");
  });

  it("changes nothing on a second answer", async () => {
    const { app, published } = await setup();
    await post(app, { questionId: QID, value: "food" });
    const res = await post(app, { questionId: QID, value: "fun" });
    expect(res.json()).toEqual({ ok: true, data: { state: "answered", accepted: false } });
    expect(published).toHaveLength(1);
  });

  it("refuses an unknown option, an unknown question and another user's question", async () => {
    const { app, published } = await setup();
    expect((await post(app, { questionId: QID, value: "nope" })).json().data.accepted).toBe(false);
    const other = "33333333-3333-4333-8333-333333333333";
    expect((await post(app, { questionId: other, value: "food" })).statusCode).toBe(404);
    expect((await post(app, { questionId: QID, value: "food" }, "intruder")).statusCode).toBe(404);
    expect(published).toHaveLength(0);
  });

  it("refuses an answer to a cancelled question", async () => {
    const { app, published } = await setup("cancelled");
    const res = await post(app, { questionId: QID, value: "food" });
    expect(res.json()).toEqual({ ok: true, data: { state: "cancelled", accepted: false } });
    expect(published).toHaveLength(0);
  });
});
