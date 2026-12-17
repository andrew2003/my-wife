import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp as ai } from "@my-wife/ai";
import { aiDemoOptions } from "../src/ai-options";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const SCHEDULE_EN = "You have 5 tasks today. After the deep work block we have lunch, honey.";

async function remark(env: NodeJS.ProcessEnv, locale: "en" | "vi") {
  const app = await ai(config, aiDemoOptions(env));
  const res = await app.inject({
    method: "POST",
    url: "/remarks",
    headers: { "x-user-id": "u1" },
    payload: { screen: "schedule", facts: { tasksToday: 5, nextBlock: "Lunch" }, locale },
  });
  return res.json().data as { text: string; source: string };
}

describe("aiDemoOptions", () => {
  it("seeds the sample own commands only when DEMO_LOGIN=1", () => {
    expect(aiDemoOptions({ DEMO_LOGIN: "1" })).toMatchObject({ seedSampleCommands: true });
    expect(aiDemoOptions({ DEMO_LOGIN: "0" })).toEqual({});
    expect(aiDemoOptions({})).toEqual({});
  });

  it("wires the demo remark provider only when DEMO_LOGIN=1", () => {
    expect(aiDemoOptions({ DEMO_LOGIN: "1" }).provider).toBeDefined();
    expect(aiDemoOptions({ DEMO_LOGIN: "0" }).provider).toBeUndefined();
    expect(aiDemoOptions({}).provider).toBeUndefined();
  });

  it("replaces the model catalog only when DEMO_LOGIN=1", () => {
    expect(aiDemoOptions({ DEMO_LOGIN: "1" }).modelCatalog).toBeDefined();
    expect(aiDemoOptions({}).modelCatalog).toBeUndefined();
  });

  it("answers the schedule remark with the canvas sentence in the demo", async () => {
    expect(await remark({ DEMO_LOGIN: "1" }, "en")).toEqual({ text: SCHEDULE_EN, source: "model" });
  });

  it("returns the fallback without DEMO_LOGIN", async () => {
    const data = await remark({}, "vi");
    expect(data).toEqual({ text: "Em ở đây với anh nè.", source: "fallback" });
  });
});
