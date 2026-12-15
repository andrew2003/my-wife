import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

describe("the frame upload route is removed", () => {
  it("POST /appeals/frame is not found, even with an image body", async () => {
    const app = createApp(config, {});
    const res = await app.inject({
      method: "POST",
      url: "/appeals/frame",
      headers: { "x-user-id": "11111111-1111-4111-8111-111111111111" },
      payload: { appealId: "11111111-1111-4111-8111-111111111111", frameBase64: "AAAA" },
    });
    expect(res.statusCode).toBe(404);
  });
});
