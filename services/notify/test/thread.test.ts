import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  InboxItemSchema,
  InboxResponseSchema,
  RecordThreadEntryResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/app";
import { InMemoryInbox } from "../src/dispatch/dispatcher";
import { InMemoryQuestionStore } from "../src/questions/question-service";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "demo-user";
const QID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-01T00:00:00.000Z");

async function setup(withAmount = false) {
  const questionStore = new InMemoryQuestionStore();
  const memory = new InMemoryInbox();
  if (withAmount) {
    await memory.add(USER, {
      pendingDigest: false,
      message: {
        id: `question-${QID}`,
        class: "question",
        message: { key: "notify.question.budget_category", params: { amountVnd: 40000 } },
        locale: "en",
        sourceService: "budget",
        isWakeUp: false,
        createdAt: NOW.toISOString(),
      },
    });
  }
  await questionStore.create({
    userId: USER,
    question: {
      id: QID,
      sourceService: "budget",
      kind: "budget_category",
      options: [{ value: "food", labelKey: "Food", label: "Eating" }],
      expiresAt: "2026-12-02T00:00:00.000Z",
      state: "delivered",
    },
  });
  const app = createApp(config, {
    inbox: memory,
    questionStore,
    now: () => NOW,
    publish: async () => {},
  });
  return app;
}
type App = Awaited<ReturnType<typeof setup>>;
const record = (app: App, body: unknown, user: string | null = USER) =>
  app.inject({
    method: "POST",
    url: "/thread/entries",
    headers: user ? { "x-user-id": user } : {},
    payload: body as object,
  });
const inbox = async (app: App, user = USER) =>
  InboxResponseSchema.parse(
    (await app.inject({ method: "GET", url: "/inbox", headers: { "x-user-id": user } })).json(),
  );
const userEntry = {
  id: "u1",
  author: "user",
  text: "Honey, I forgot the code.",
  origin: "web",
  createdAt: "2026-12-01T08:05:00.000Z",
};
const replyEntry = {
  id: "r1",
  author: "bot",
  text: "Noted.",
  createdAt: "2026-12-01T08:05:01.000Z",
};

describe("POST /thread/entries", () => {
  it("requires the forwarded user id", async () => {
    expect((await record(await setup(), userEntry, null)).statusCode).toBe(401);
  });

  it("rejects a user entry without origin and a bot entry with one", async () => {
    const app = await setup();
    expect((await record(app, { ...userEntry, origin: undefined })).statusCode).toBe(400);
    expect((await record(app, { ...replyEntry, origin: "web" })).statusCode).toBe(400);
    expect((await record(app, { ...userEntry, text: "" })).statusCode).toBe(400);
  });

  it("lists the user message and the reply with author, text and origin", async () => {
    const app = await setup();
    const res = await record(app, userEntry);
    expect(RecordThreadEntryResponseSchema.parse(res.json())).toEqual({
      ok: true,
      data: { recorded: true },
    });
    await record(app, replyEntry);
    const body = await inbox(app);
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.items.map((i) => i.id)).toEqual(["r1", "u1"]);
    expect(body.data.items[1]).toMatchObject({
      class: "reply",
      author: "user",
      text: "Honey, I forgot the code.",
      origin: "web",
      messageKey: "notify.thread.user",
      question: null,
    });
    expect(body.data.items[0]).toMatchObject({
      class: "reply",
      author: "bot",
      text: "Noted.",
      origin: null,
      messageKey: "notify.thread.reply",
    });
  });

  it("is idempotent on the id and private per user", async () => {
    const app = await setup();
    await record(app, userEntry);
    const again = await record(app, userEntry);
    expect(again.json()).toEqual({ ok: true, data: { recorded: false } });
    const body = await inbox(app);
    if (!body.ok) throw new Error("expected ok");
    expect(body.data.items).toHaveLength(1);
    const other = await inbox(app, "someone-else");
    if (!other.ok) throw new Error("expected ok");
    expect(other.data.items).toHaveLength(0);
  });

  it("keeps bot items parsing with the defaults", () => {
    const item = InboxItemSchema.parse({
      id: "m1",
      class: "digest",
      messageKey: "k",
      params: {},
      question: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    expect(item).toMatchObject({ author: "bot", text: null, origin: null });
  });
});

describe("answering a quick reply", () => {
  it("records the answer as the user's message and the confirmation as the reply", async () => {
    const app = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/questions/answer",
      headers: { "x-user-id": USER },
      payload: { questionId: QID, value: "food" },
    });
    expect(res.json().data.accepted).toBe(true);
    // A second answer records nothing more.
    await app.inject({
      method: "POST",
      url: "/questions/answer",
      headers: { "x-user-id": USER },
      payload: { questionId: QID, value: "food" },
    });
    const body = await inbox(app);
    if (!body.ok) throw new Error("expected ok");
    const thread = body.data.items.filter((i) => i.class === "reply");
    expect(thread).toHaveLength(2);
    const [confirm, answer] = thread;
    expect(answer).toMatchObject({ author: "user", text: "Eating", origin: "web", topic: "money" });
    expect(confirm).toMatchObject({
      author: "bot",
      messageKey: "notify.thread.answer_confirmed",
      params: { value: "food", label: "Eating" },
      topic: "money",
    });
  });

  it("carries the amount of the ask in the confirmation when the ask had one", async () => {
    const app = await setup(true);
    await app.inject({
      method: "POST",
      url: "/questions/answer",
      headers: { "x-user-id": USER },
      payload: { questionId: QID, value: "food" },
    });
    const body = await inbox(app);
    if (!body.ok) throw new Error("expected ok");
    const confirm = body.data.items.find((i) => i.messageKey === "notify.thread.answer_confirmed");
    expect(confirm).toMatchObject({ params: { value: "food", label: "Eating", amountVnd: 40000 } });
  });
});

describe("sticker thread entries (B-112)", () => {
  it("stores the sticker and returns it on the inbox item", async () => {
    const app = await setup();
    const sticker = { ...userEntry, id: "s1", text: "cheer", sticker: "cheer" };
    expect((await record(app, sticker)).statusCode).toBe(200);
    expect((await record(app, { ...userEntry, id: "s2", sticker: "dance" })).statusCode).toBe(400);
    const body = await inbox(app);
    if (!body.ok) throw new Error("expected ok");
    const items = body.data.items;
    expect(items.find((i) => i.id === "s1")).toMatchObject({ sticker: "cheer", text: "cheer" });
    expect(items.find((i) => i.id === "u1")?.sticker ?? null).toBeNull();
  });
});
