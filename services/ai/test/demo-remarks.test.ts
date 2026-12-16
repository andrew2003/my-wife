import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";
import { createDemoRemarkProvider } from "../src/llm";
import { renderMessage } from "../src/i18n";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

async function ask(payload: Record<string, unknown>) {
  const app = await createApp(config, {
    provider: createDemoRemarkProvider(),
    readSettings: async () => ({}),
  });
  const res = await app.inject({
    method: "POST",
    url: "/remarks",
    headers: { "x-user-id": "u1" },
    payload,
  });
  return res.json().data as { text: string; source: string };
}

describe("ai.remark.fallback (Q-0019)", () => {
  it("uses the canvas sentence in vi", () => {
    expect(renderMessage({ key: "ai.remark.fallback", params: {} }, "vi")).toBe(
      "Em ở đây với anh nè.",
    );
  });
});

describe("demo remark provider", () => {
  it.each([
    ["en", "Lunch", "You have 5 tasks today. After the deep work block we have lunch, honey."],
    [
      "vi",
      "Ăn trưa",
      "Hôm nay anh có 5 việc. Xong khối làm việc sâu là mình ăn trưa nha chồng yêu.",
    ],
  ])("answers the schedule screen in %s with the canvas sentence", async (locale, block, text) => {
    const data = await ask({
      screen: "schedule",
      facts: { tasksToday: 5, nextBlock: block },
      locale,
    });
    expect(data).toEqual({ text, source: "model" });
  });

  it("fills the count from the facts", async () => {
    const data = await ask({
      screen: "schedule",
      facts: { tasksToday: 3, nextBlock: "Lunch" },
      locale: "en",
    });
    expect(data.text).toContain("3 tasks");
    expect(data.source).toBe("model");
  });

  it.each([
    ["an unknown screen", { screen: "nowhere", facts: { tasksToday: 5, nextBlock: "Lunch" } }],
    ["missing facts", { screen: "schedule", facts: { tasksToday: 5 } }],
    ["a non-numeric count", { screen: "schedule", facts: { tasksToday: "x", nextBlock: "Lunch" } }],
  ])("returns the localized fallback for %s", async (_n, body) => {
    const data = await ask({ ...body, locale: "vi" });
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });

  it("delegates requests that are not remarks to the base provider", async () => {
    const provider = createDemoRemarkProvider();
    const res = await provider.complete({ system: "persona", userText: "hello", locale: "en" });
    expect(res.text).toBe("hello");
  });
});

describe("demo remark of the home screen", () => {
  const facts = { tasksDone: 1, tasksToday: 6, nextBlock: "Deep work block" };

  it.each([
    ["en", 9, "You are up, honey? I have arranged today's schedule, we start at 9."],
    ["vi", 9, "Anh yêu dậy rồi à? Em xếp lịch hôm nay xong rồi nè, 9 giờ mình bắt đầu nha."],
    ["en", "14:30", "You are up, honey? I have arranged today's schedule, we start at 14:30."],
    ["vi", "14:30", "Anh yêu dậy rồi à? Em xếp lịch hôm nay xong rồi nè, 14:30 mình bắt đầu nha."],
  ])("answers in %s with the canvas sentence (start %s)", async (locale, nextStart, text) => {
    const data = await ask({ screen: "home", facts: { ...facts, nextStart }, locale });
    expect(data).toEqual({ text, source: "model" });
  });

  it("returns the localized fallback when no block is left to start", async () => {
    const data = await ask({ screen: "home", facts, locale: "vi" });
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });
});
