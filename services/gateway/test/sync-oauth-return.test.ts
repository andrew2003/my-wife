import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, SESSION_COOKIE } from "../src/app";

const LOCATION = "https://wife.example.test/onboarding?step=3&calendar=google&result=connected";

describe("the Google Calendar return path", () => {
  it("passes the redirect on for the signed-in user and logs no code or state", async () => {
    const logs: string[] = [];
    const logStream = new PassThrough();
    logStream.on("data", (c) => logs.push(String(c)));
    const seen: { url: string; userId?: string }[] = [];
    const app = await createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "debug" }),
      {},
      {
        logStream,
        upstreams: {
          identity: "http://identity",
          budget: "",
          schedule: "",
          rules: "",
          sync: "http://sync",
        },
        fetch: (async (url: string, init: RequestInit) => {
          if (url === "http://identity/sessions/verify")
            return Response.json({ ok: true, data: { user: { id: "u1", role: "member" } } });
          seen.push({ url, userId: (init.headers as Record<string, string>)["x-user-id"] });
          return new Response(null, { status: 302, headers: { location: LOCATION } });
        }) as unknown as typeof fetch,
      },
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/sync/link/google/callback?code=code-secret&state=state-secret",
      headers: { cookie: `${SESSION_COOKIE}=good` },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(LOCATION);
    expect(seen).toEqual([
      {
        url: "http://sync/sync/link/google/callback?code=code-secret&state=state-secret",
        userId: "u1",
      },
    ]);
    expect(logs.join("")).not.toContain("code-secret");
    expect(logs.join("")).not.toContain("state-secret");

    const anonymous = await app.inject({
      method: "GET",
      url: "/api/sync/link/google/callback?code=c&state=s",
    });
    expect(anonymous.statusCode).toBe(401);
  });
});
