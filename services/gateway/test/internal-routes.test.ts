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

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Routes that only schedulers and other services call, on the services' own ports. */
describe("gateway internal routes", () => {
  it.each<[Method, string]>([
    // Scheduled jobs.
    ["POST", "/api/monitor/jobs/gap-check"],
    ["POST", "/api/monitor/jobs/late-start"],
    ["POST", "/api/monitor/jobs/urgent"],
    ["POST", "/api/ai/jobs/summaries"],
    ["POST", "/api/ai/jobs/wake-photos"],
    ["POST", "/api/budget/jobs/unknown-deadline"],
    ["POST", "/api/jobs/closing"],
    ["POST", "/api/jobs/week-boundary"],
    ["POST", "/api/notify/jobs/any"],
    ["POST", "/api/Monitor//Jobs/urgent/"],
    ["POST", "/api/monitor/%6Aobs/urgent"],
    // Event intake: events arrive over NATS or from another service.
    ["POST", "/api/monitor/events/week-closed"],
    ["POST", "/api/events/consent-revoked"],
    ["POST", "/api/events/fault-detected"],
    // Habit days feed the tapering review.
    ["POST", "/api/routines/habit-days"],
    ["POST", "/api/Routines/Habit-Days/?a=1"],
    // Other service-to-service routes.
    ["POST", "/api/notify/thread/entries"],
    ["PUT", "/api/notify/action-items"],
    ["POST", "/api/ai/evidence/read"],
    ["GET", "/api/ai/commands/definitions"],
    ["GET", "/api/ingest/receipts/r1/raw-email"],
  ])("answers 404 to %s %s without calling a service", async (method, url) => {
    const { app, urls } = await setup();
    const res = await app.inject({
      method,
      url,
      headers,
      payload: method === "GET" ? undefined : {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, error: { code: "gateway.not_found" } });
    expect(urls).toEqual([]);
  });

  it.each<[Method, string, string]>([
    ["GET", "/api/notify/action-items", "http://notify/action-items"],
    ["GET", "/api/ingest/receipts/r1", "http://ingest/receipts/r1"],
    ["GET", "/api/ai/commands/system", "http://ai/commands/system"],
    ["DELETE", "/api/ai/commands/custom/jobs", "http://ai/commands/custom/jobs"],
    ["PUT", "/api/ai/commands/custom/events", "http://ai/commands/custom/events"],
    ["POST", "/api/routines/checkins", "http://schedule/routines/checkins"],
    ["GET", "/api/routines", "http://schedule/routines"],
  ])("still forwards %s %s", async (method, url, upstream) => {
    const { app, urls } = await setup();
    const res = await app.inject({ method, url, headers });
    expect(res.statusCode).toBe(200);
    expect(urls.at(-1)).toBe(upstream);
  });
});
