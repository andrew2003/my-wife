import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { createUploadBudget } from "../src/upload-budget";

async function setup() {
  const log: string[] = [];
  const uploads = createUploadBudget(() => log.push("collect"));
  const app = Fastify();
  app.post("/up", uploads.route({ maxWaitMs: 100, tooLarge: "too_large" }), async (req) => {
    const room = uploads.start(req);
    log.push("handle");
    room.release();
    return { ok: true };
  });
  const send = (bytes: number) =>
    app.inject({ method: "POST", url: "/up", payload: { file: "a".repeat(bytes) } });
  return { log, send };
}

describe("memory of earlier uploads", () => {
  it("is collected before a large upload is read", async () => {
    const { log, send } = await setup();
    await send(5 * 1024 * 1024);
    await send(5 * 1024 * 1024);
    expect(log).toEqual(["collect", "handle", "collect", "handle"]);
  });

  it("is left to the runtime for a small one", async () => {
    const { log, send } = await setup();
    await send(100 * 1024);
    expect(log).toEqual(["handle"]);
  });

  it("can be collected in the deployed container", () => {
    const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
    expect(dockerfile).toContain('"--expose-gc"');
  });
});
