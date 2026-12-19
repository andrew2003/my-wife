import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { Locale } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { FakeLlmProvider } from "../src/llm";
import { renderMessage } from "../src/i18n";

const config = loadConfig({
  SESSION_SECRET: "x".repeat(32),
  LOG_LEVEL: "silent",
  UI_LANGUAGE: "vi",
});

async function setup(readLocale: (userId: string) => Promise<Locale | null>) {
  const provider = new FakeLlmProvider({ reply: () => ({ text: "ok", toolCalls: [] }) });
  const app = await createApp(config, { provider, readSettings: async () => ({}), readLocale });
  const post = async (text: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/chat/message",
        headers: { "x-user-id": "u1" },
        payload: { text },
      })
    ).json();
  return { provider, post };
}

const voiceStart = (locale: Locale) =>
  renderMessage({ key: "ai.persona.voice", params: { self: "", user: "" } }, locale).slice(0, 20);

describe("POST /chat/message uses the user's locale (B-107)", () => {
  it("renders a command reply in the user's locale, not UI_LANGUAGE", async () => {
    const { post } = await setup(async () => "en");
    const body = await post("/help");
    expect(body.data.reply.text).toContain(
      renderMessage({ key: "commands.help", params: { list: "" } }, "en").split("\n")[0],
    );
  });

  it("builds the model prompt in the user's locale", async () => {
    const { provider, post } = await setup(async (userId) => (userId === "u1" ? "en" : "vi"));
    await post("hello there");
    expect(provider.requests[0]?.system).toContain(voiceStart("en"));
    expect(provider.requests[0]?.system).not.toContain(voiceStart("vi"));
  });

  it("falls back to UI_LANGUAGE when the locale is unknown or the read fails", async () => {
    for (const reader of [async () => null, async () => Promise.reject(new Error("down"))]) {
      const { provider, post } = await setup(reader);
      await post("hello there");
      expect(provider.requests[0]?.system).toContain(voiceStart("vi"));
    }
  });
});
