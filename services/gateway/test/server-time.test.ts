import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, SESSION_COOKIE } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const headers = { cookie: `${SESSION_COOKIE}=good` };

async function setup() {
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(url);
    return new Response(
      JSON.stringify({ ok: true, data: { user: { id: "u1", role: "user" }, fresh: true } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const names = ["identity", "budget", "schedule", "rules", "ai", "notify", "ingest", "monitor"];
  const upstreams = Object.fromEntries([...names, "sync"].map((n) => [n, `http://${n}`])) as Record<
    "identity" | "budget" | "schedule" | "rules",
    string
  >;
  const app = await createApp(config, {}, { fetch: fetchFn, upstreams });
  return { app, urls };
}

/** The server clock is the only clock for a browser: `at` never reaches a service. */
describe("gateway server time", () => {
  it.each([
    ["/api/routines?at=2099-01-01T00:00:00.000Z", "http://schedule/routines"],
    ["/api/routines?%61t=2099-01-01T00:00:00.000Z", "http://schedule/routines"],
    ["/api/routines?at=2099-01-01&at=2098-01-01", "http://schedule/routines"],
    ["/api/routines?at", "http://schedule/routines"],
    ["/api/Routines/?at=2099-01-01", "http://schedule/Routines"],
    ["/api/routines?a=1&at=2099-01-01&b=x%26y+z", "http://schedule/routines?a=1&b=x%26y+z"],
    ["/api/budget/cycle?at=2099-01-01&cycle=current", "http://budget/budget/cycle?cycle=current"],
    ["/api/notify/inbox?at=2099-01-01", "http://notify/inbox"],
    ["/api/monitor/tickets/open?at=2099-01-01", "http://monitor/tickets/open"],
  ])("drops the client time of %s", async (url, upstream) => {
    const { app, urls } = await setup();
    const res = await app.inject({ method: "GET", url, headers });
    expect(res.statusCode).toBe(200);
    expect(urls.at(-1)).toBe(upstream);
  });

  it("drops the client time of a public sign-in route", async () => {
    const { app, urls } = await setup();
    await app.inject({ method: "GET", url: "/api/auth/google/callback?code=c&at=2099-01-01" });
    expect(urls.at(-1)).toBe("http://identity/auth/google/callback?code=c");
  });

  it("drops the client time of an evidence upload", async () => {
    const { app, urls } = await setup();
    await app.inject({
      method: "POST",
      url: "/api/faults/f1/answer?at=2099-01-01",
      headers: { ...headers, "content-type": "application/json" },
      payload: "{}",
    });
    expect(urls.at(-1)).toBe("http://rules/faults/f1/answer");
  });

  it("keeps other parameters whose name or value only looks like the time", async () => {
    const { app, urls } = await setup();
    await app.inject({ method: "GET", url: "/api/checklist?date=2026-11-26&atx=at", headers });
    expect(urls.at(-1)).toBe("http://schedule/checklist?date=2026-11-26&atx=at");
  });
});
