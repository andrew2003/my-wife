import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/app";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const USER = "11111111-1111-4111-8111-111111111111";

describe("appeal routes are removed", () => {
  it.each(["/appeals", "/appeals/decide", "/appeals/frame"])(
    "POST %s is not found",
    async (url) => {
      const app = createApp(config, {});
      const res = await app.inject({
        method: "POST",
        url,
        headers: { "x-user-id": USER },
        payload: { subjectKind: "fault", subjectId: USER, reasonText: "x" },
      });
      expect(res.statusCode).toBe(404);
    },
  );
});
