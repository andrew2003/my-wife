import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { RecordThreadEntryRequestSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { FakeLlmProvider } from "../src/llm";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "vi",
});

async function setup(recordThreadEntry: (userId: string, entry: unknown) => Promise<void>) {
  const provider = new FakeLlmProvider({ reply: () => ({ text: "hello back", toolCalls: [] }) });
  const app = await createApp(config, {
    provider,
    readSettings: async () => ({}),
    readLocale: async () => "en",
    recordThreadEntry,
  });
  const post = async (text: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/chat/message",
        headers: { "x-user-id": "u1" },
        payload: { text },
      })
    ).json();
  return post;
}

describe("POST /chat/message records the thread (B-110)", () => {
  it("sends the user entry and the bot reply to notify", async () => {
    const calls: { userId: string; entry: unknown }[] = [];
    const post = await setup(async (userId, entry) => {
      calls.push({ userId, entry });
    });
    const body = await post("hi there");
    expect(body.data.reply.text).toBe("hello back");
    expect(calls).toHaveLength(2);
    const [user, bot] = calls.map((c) => RecordThreadEntryRequestSchema.parse(c.entry));
    expect(calls.every((c) => c.userId === "u1")).toBe(true);
    expect(user).toMatchObject({ author: "user", origin: "web", text: "hi there" });
    expect(bot).toMatchObject({ author: "bot", text: "hello back" });
    expect(bot?.origin).toBeUndefined();
    expect(bot?.id).toBe(body.data.messageId);
  });

  it("records command replies too", async () => {
    const calls: unknown[] = [];
    const post = await setup(async (_u, entry) => {
      calls.push(entry);
    });
    await post("/help");
    expect(calls).toHaveLength(2);
  });

  it("still answers the user when notify fails", async () => {
    const post = await setup(async () => {
      throw new Error("notify down");
    });
    const body = await post("hi there");
    expect(body.ok).toBe(true);
    expect(body.data.reply.text).toBe("hello back");
  });
});
