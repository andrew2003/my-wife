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
    // Focus sessions of monitor open and close from schedule's events; a browser that could do
    // it would avoid heartbeat_lost and late_start faults.
    ["POST", "/api/monitor/sessions/start"],
    ["POST", "/api/monitor/sessions/ms1/end"],
    ["POST", "/api/monitor/sessions/start/"],
    ["POST", "/api/monitor/sessions/ms1/end/?a=1"],
    ["POST", "/api/Monitor/Sessions/START"],
    ["POST", "/api/MONITOR/sessions/ms1/End"],
    ["POST", "/api//monitor//sessions//start"],
    ["POST", "/api/monitor/sessions//ms1//end//"],
    ["POST", "/api/%6Donitor/%73essions/%73tart"],
    ["POST", "/api/monitor/sessions/ms1/%65nd"],
    ["POST", "/api/monitor/sessions/ms1%3F/end"],
    ["POST", "/api/monitor/sessions/%2e/start"],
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

  it.each([
    "/api/monitor/sessions%2Fstart",
    "/api/monitor/sessions/ms1%2Fend",
    "/api/monitor%5Csessions%5Cstart",
    "/api/monitor/sessions/ms1/%2565nd",
  ])("answers 400 to POST %s without calling a service", async (url) => {
    const { app, urls } = await setup();
    const res = await app.inject({ method: "POST", url, headers, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(urls).toEqual([]);
  });

  it.each<[Method, string, string]>([
    ["GET", "/api/monitor/sessions/ms1/summary", "http://monitor/sessions/ms1/summary"],
    ["POST", "/api/monitor/breaks/start", "http://monitor/breaks/start"],
    ["POST", "/api/monitor/breaks/end", "http://monitor/breaks/end"],
    ["POST", "/api/monitor/heartbeat", "http://monitor/heartbeat"],
    ["POST", "/api/sessions/start", "http://schedule/sessions/start"],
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
