/** The dev runner runs the conversation summary job of `ai` (#1657). */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { InMemoryMemoryStore } from "@my-wife/ai";
import { startAll, type Runner } from "../src/runner";

let runner: Runner | undefined;
afterEach(async () => {
  await runner?.stop();
});

describe("summary job in the dev runner", () => {
  it("summarises a long chat", async () => {
    const memoryStore = new InMemoryMemoryStore();
    const config = loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "silent",
      UI_LANGUAGE: "en",
    });
    runner = await startAll(config, {
      ephemeralPorts: true,
      ai: {
        memoryStore,
        readSettings: async () => ({
          "ai.summary_trigger_messages": 2,
          "ai.recent_messages_kept": 1,
        }),
      },
    });
    const res = await fetch(`${runner.urls.ai}/chat/message`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "u1" },
      body: JSON.stringify({ text: "I like rice" }),
    });
    expect(res.ok).toBe(true);
    await runner.runSummaryJob();
    expect((await memoryStore.list("u1")).map((m) => m.source)).toContain("summary");
  });
});
