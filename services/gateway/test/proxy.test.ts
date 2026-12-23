import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  GetSettingsResponseSchema,
  ListPenaltiesResponseSchema,
  SessionResponseSchema,
} from "@my-wife/contracts";
import { createApp, SESSION_COOKIE } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const user = {
  id: "u1",
  email: "a@example.com",
  role: "user",
  state: "active",
  locale: "vi",
  lastSeenAt: null,
};
const session = { ok: true, data: { user, expiresAt: "2026-02-01T00:00:00.000Z" } };

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function setup() {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body as string | undefined,
    });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url === "http://identity/sessions/verify") {
      const token = JSON.parse(String(init.body)).token;
      if (token === "admin")
        return json(200, {
          ok: true,
          data: { ...session.data, fresh: true, user: { ...user, role: "admin" } },
        });
      if (token === "stale-admin")
        return json(200, {
          ok: true,
          data: { ...session.data, fresh: false, user: { ...user, role: "admin" } },
        });
      return token === "good"
        ? json(200, session)
        : json(401, { ok: false, error: { code: "identity.invalid_session" } });
    }
    if (url.startsWith("http://identity/auth/google")) {
      const headers = new Headers({ location: "/onboarding" });
      headers.append("set-cookie", "mw_session=t; Path=/; HttpOnly");
      headers.append("set-cookie", "mw_oauth=; Path=/; Max-Age=0");
      return new Response(null, { status: 302, headers });
    }
    if (url === "http://identity/auth/sign-out") return new Response(null, { status: 204 });
    if (url.startsWith("http://identity/admin/"))
      return json(200, { ok: true, data: { admin: 1 } });
    if (url.startsWith("http://sync/")) return json(200, { ok: true, data: { sync: 1 } });
    if (url.startsWith("http://schedule/")) return json(200, { ok: true, data: { sched: 1 } });
    if (url.startsWith("http://rules/penalties"))
      return json(200, { ok: true, data: { penalties: [], suspendedTotalVnd: 0 } });
    if (url.startsWith("http://rules/")) return json(200, { ok: true, data: { contract: 1 } });
    if (url.startsWith("http://budget/")) return json(201, { ok: true, data: { raw: 1 } });
    if (url === "http://identity/settings") return json(200, { ok: true, data: { values: {} } });
    return json(404, { ok: false, error: { code: "x" } });
  }) as unknown as typeof fetch;
  const app = createApp(
    config,
    {},
    {
      fetch: fetchFn,
      upstreams: {
        identity: "http://identity",
        budget: "http://budget",
        schedule: "http://schedule",
        rules: "http://rules",
        sync: "http://sync",
      },
    },
  );
  return { app, calls };
}

describe("gateway session proxy", () => {
  it("serves GET /api/me from identity for a valid session", async () => {
    const { app } = setup();
    const res = await (
      await app
    ).inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: `${SESSION_COOKIE}=good` },
    });
    expect(res.statusCode).toBe(200);
    expect(SessionResponseSchema.safeParse(res.json()).success).toBe(true);
  });

  it("returns 401 envelope and forwards nothing without a session", async () => {
    const { app, calls } = setup();
    const res = await (await app).inject({ method: "GET", url: "/api/settings" });
    expect(res.statusCode).toBe(401);
    expect(GetSettingsResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(res.json().ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("rejects an invalid session without forwarding the request", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "GET",
      url: "/api/settings",
      headers: { cookie: `${SESSION_COOKIE}=bad` },
    });
    expect(res.statusCode).toBe(401);
    expect(calls.map((c) => c.url)).toEqual(["http://identity/sessions/verify"]);
  });

  it("forwards a web activity report to schedule as the session user", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "POST",
      url: "/api/sleep/activity",
      headers: { cookie: `${SESSION_COOKIE}=good`, "x-user-id": "someone-else" },
    });
    expect(res.statusCode).toBe(200);
    const forwarded = calls.find((c) => c.url === "http://schedule/sleep/activity");
    expect(forwarded?.method).toBe("POST");
    expect(forwarded?.headers["x-user-id"]).toBe(user.id);
    expect(forwarded?.body).toBeUndefined();
  });

  it.each(["/api/sleep/activity", "/api/Sleep/Activity/", "/api//sleep/activity?x=1"])(
    "drops the body of %s, so a browser cannot choose the time",
    async (url) => {
      const { app, calls } = setup();
      await (
        await app
      ).inject({
        method: "POST",
        url,
        headers: { cookie: `${SESSION_COOKIE}=good` },
        payload: { at: "2026-01-01T16:30:00.000Z" },
      });
      const forwarded = calls.find((c) => c.url.startsWith("http://schedule/"));
      expect(forwarded).toBeDefined();
      expect(forwarded?.body).toBeUndefined();
    },
  );

  it("refuses a web activity report without a session", async () => {
    const { app, calls } = setup();
    const res = await (await app).inject({ method: "POST", url: "/api/sleep/activity" });
    expect(res.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("forwards identity routes with the user id", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "GET",
      url: "/api/settings",
      headers: { cookie: `${SESSION_COOKIE}=good` },
    });
    expect(GetSettingsResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(calls[1]?.headers["x-user-id"]).toBe("u1");
    expect(calls[1]?.headers.cookie).toBeUndefined();
  });

  it("forwards budget routes with the user id and returns the response unchanged", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "POST",
      url: "/api/budget/cycles",
      headers: { cookie: `${SESSION_COOKIE}=good`, "content-type": "application/json" },
      payload: { weeks: 4 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ ok: true, data: { raw: 1 } });
    expect(calls[1]).toMatchObject({
      url: "http://budget/budget/cycles",
      method: "POST",
      headers: { "x-user-id": "u1" },
    });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ weeks: 4 });
  });

  it("forwards checklist and task routes to schedule with the user id", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good`, "content-type": "application/json" };
    const get = await (
      await app
    ).inject({ method: "GET", url: "/api/checklist?date=2026-11-26", headers });
    expect(get.json()).toEqual({ ok: true, data: { sched: 1 } });
    expect(calls[1]).toMatchObject({
      url: "http://schedule/checklist?date=2026-11-26",
      headers: { "x-user-id": "u1" },
    });
    await (
      await app
    ).inject({ method: "POST", url: "/api/tasks/complete", headers, payload: { taskId: "t" } });
    expect(calls.at(-1)).toMatchObject({ url: "http://schedule/tasks/complete", method: "POST" });
  });

  it("forwards session routes to schedule with the user id", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    await (await app).inject({ method: "GET", url: "/api/sessions/active?taskId=t1", headers });
    expect(calls[1]).toMatchObject({
      url: "http://schedule/sessions/active?taskId=t1",
      headers: { "x-user-id": "u1" },
    });
  });

  it("forwards contract routes to rules with the user id", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good`, "content-type": "application/json" };
    const res = await (
      await app
    ).inject({ method: "POST", url: "/api/contracts/sign", headers, payload: { cycleId: "c1" } });
    expect(res.json()).toEqual({ ok: true, data: { contract: 1 } });
    expect(calls[1]).toMatchObject({
      url: "http://rules/contracts/sign",
      method: "POST",
      headers: { "x-user-id": "u1" },
    });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ cycleId: "c1" });
  });

  it("forwards /api/penalties to rules and returns a ListPenaltiesResponse", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    const res = await (await app).inject({ method: "GET", url: "/api/penalties", headers });
    expect(res.statusCode).toBe(200);
    expect(ListPenaltiesResponseSchema.safeParse(res.json()).success).toBe(true);
    expect(calls[1]).toMatchObject({
      url: "http://rules/penalties",
      headers: { "x-user-id": "u1" },
    });
  });

  it("forwards appeals, faults and nested fault answers to rules with the user id", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good`, "content-type": "application/json" };
    await (
      await app
    ).inject({
      method: "POST",
      url: "/api/appeals",
      headers,
      payload: { subjectKind: "fault", subjectId: "f1", reasonText: "present" },
    });
    expect(calls[1]).toMatchObject({
      url: "http://rules/appeals",
      method: "POST",
      headers: { "x-user-id": "u1" },
    });
    await (await app).inject({ method: "GET", url: "/api/faults", headers });
    expect(calls.at(-1)).toMatchObject({ url: "http://rules/faults", method: "GET" });
    await (await app).inject({ method: "POST", url: "/api/appeals/frame", headers, payload: {} });
    expect(calls.at(-1)).toMatchObject({ url: "http://rules/appeals/frame" });
    await (
      await app
    ).inject({ method: "POST", url: "/api/faults/f1/answer", headers, payload: {} });
    expect(calls.at(-1)).toMatchObject({
      url: "http://rules/faults/f1/answer",
      headers: { "x-user-id": "u1" },
    });
  });

  it("forwards wake routes to schedule with the user id", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    const res = await (await app).inject({ method: "GET", url: "/api/wake/today", headers });
    expect(res.json()).toEqual({ ok: true, data: { sched: 1 } });
    expect(calls[1]).toMatchObject({
      url: "http://schedule/wake/today",
      headers: { "x-user-id": "u1" },
    });
  });

  it("forwards timetable rows to schedule", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    await (await app).inject({ method: "GET", url: "/api/timetable-rows", headers });
    expect(calls.at(-1)).toMatchObject({
      url: "http://schedule/timetable-rows",
      headers: { "x-user-id": "u1" },
    });
  });

  it("forwards the sample cycle to budget and no longer serves a sample schedule", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    const sched = await (await app).inject({ method: "GET", url: "/api/sample-schedule", headers });
    expect(sched.statusCode).toBe(404);
    await (await app).inject({ method: "GET", url: "/api/budget/sample-cycle", headers });
    expect(calls.some((c) => String(c.url).startsWith("http://schedule/sample-schedule"))).toBe(
      false,
    );
    expect(calls.at(-1)).toMatchObject({
      url: "http://budget/budget/sample-cycle",
      headers: { "x-user-id": "u1" },
    });
  });

  it("forwards weeks and templates routes to schedule with the user id", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    const week = await (
      await app
    ).inject({ method: "GET", url: "/api/weeks/2026-11-23?x=1", headers });
    expect(week.statusCode).toBe(200);
    expect(calls[1]).toMatchObject({
      url: "http://schedule/weeks/2026-11-23?x=1",
      headers: { "x-user-id": "u1" },
    });
    await (await app).inject({ method: "GET", url: "/api/templates", headers });
    expect(calls.at(-1)).toMatchObject({
      url: "http://schedule/templates",
      headers: { "x-user-id": "u1" },
    });
  });

  it("has no public route: invitation accept needs a session (ADR 0024)", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({ method: "POST", url: "/api/invitations/accept", payload: { token: "t" } });
    expect(res.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("serves the two Google sign-in routes without a session and keeps redirect and cookies", async () => {
    const { app, calls } = setup();
    for (const url of ["/api/auth/google", "/api/auth/google/callback?state=s&code=c"]) {
      const res = await (await app).inject({ method: "GET", url });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/onboarding");
      expect(res.headers["set-cookie"]).toHaveLength(2);
    }
    expect(calls.map((c) => c.url)).toEqual([
      "http://identity/auth/google",
      "http://identity/auth/google/callback?state=s&code=c",
    ]);
  });

  it.each(["/api/auth/google", "/api/auth/google/callback?state=s&code=c"])(
    "forwards only the mw_oauth cookie to identity on %s",
    async (url) => {
      const { app, calls } = setup();
      const cookie = `${SESSION_COOKIE}=good; other=1; mw_oauth=sealed.mac; mw_oauth_x=2`;
      await (await app).inject({ method: "GET", url, headers: { cookie, "x-user-id": "forged" } });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.headers).toEqual({ cookie: "mw_oauth=sealed.mac" });
    },
  );

  it("sends no cookie header on a public route without mw_oauth", async () => {
    const { app, calls } = setup();
    await (
      await app
    ).inject({
      method: "GET",
      url: "/api/auth/google",
      headers: { cookie: `${SESSION_COOKIE}=good` },
    });
    expect(calls[0]!.headers).toEqual({});
  });

  it("never forwards mw_oauth on a signed-in route", async () => {
    const { app, calls } = setup();
    await (
      await app
    ).inject({
      method: "GET",
      url: "/api/settings",
      headers: { cookie: `${SESSION_COOKIE}=good; mw_oauth=sealed.mac` },
    });
    expect(calls.every((c) => c.headers.cookie === undefined)).toBe(true);
  });

  it("forwards schedule-owned routines, days-off, sleep, special-modes and subtasks", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good`, "content-type": "application/json" };
    const cases: [string, string, string][] = [
      ["GET", "/api/routines", "http://schedule/routines"],
      ["POST", "/api/routines/level-changes", "http://schedule/routines/level-changes"],
      ["DELETE", "/api/routines/level-changes/r1", "http://schedule/routines/level-changes/r1"],
      ["POST", "/api/routines/checkins", "http://schedule/routines/checkins"],
      ["GET", "/api/days-off?month=2026-12", "http://schedule/days-off?month=2026-12"],
      ["POST", "/api/days-off", "http://schedule/days-off"],
      ["DELETE", "/api/days-off/2026-12-20", "http://schedule/days-off/2026-12-20"],
      ["GET", "/api/sleep/night", "http://schedule/sleep/night"],
      ["POST", "/api/special-modes", "http://schedule/special-modes"],
      ["GET", "/api/special-modes", "http://schedule/special-modes"],
      ["POST", "/api/subtasks/done", "http://schedule/subtasks/done"],
    ];
    for (const [method, url, upstream] of cases) {
      const res = await (
        await app
      ).inject({
        method: method as "GET",
        url,
        headers: method === "POST" ? headers : { cookie: headers.cookie },
        payload: method === "POST" ? {} : undefined,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, data: { sched: 1 } });
      expect(calls.at(-1)).toMatchObject({
        url: upstream,
        method,
        headers: { "x-user-id": "u1" },
      });
    }
  });

  it("forwards /api/rewards to rules with the user id", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({ method: "GET", url: "/api/rewards", headers: { cookie: `${SESSION_COOKIE}=good` } });
    expect(res.statusCode).toBe(200);
    expect(calls.at(-1)).toMatchObject({
      url: "http://rules/rewards",
      headers: { "x-user-id": "u1" },
    });
  });
});

describe("gateway admin guard", () => {
  it("returns 403 for a non-admin session and forwards nothing", async () => {
    const { app, calls } = setup();
    for (const url of ["/api/admin/invitations", "/api/admin"]) {
      const res = await (
        await app
      ).inject({ method: "GET", url, headers: { cookie: `${SESSION_COOKIE}=good` } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ ok: false, error: { code: "gateway.forbidden" } });
    }
    expect(calls.filter((c) => c.url.includes("/admin"))).toHaveLength(0);
  });

  it.each([
    "/api/x/../admin/users",
    "/api/x/%2e%2e/admin/users",
    "/api/%61dmin/users",
    "/api/Admin/users",
    "/api/ADMIN",
    "/api//admin/users",
    "/api/%41dmin/users",
  ])("does not let %s bypass the admin guard", async (url) => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({ method: "GET", url, headers: { cookie: `${SESSION_COOKIE}=good` } });
    expect([400, 403]).toContain(res.statusCode);
    expect(calls.filter((c) => !c.url.endsWith("/sessions/verify"))).toHaveLength(0);
  });

  it("returns 401 without a session on admin paths", async () => {
    const { app } = setup();
    const res = await (await app).inject({ method: "GET", url: "/api/admin/users" });
    expect(res.statusCode).toBe(401);
  });

  it("requires a fresh sign-in for an admin session older than the limit", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "GET",
      url: "/api/admin/users",
      headers: { cookie: `${SESSION_COOKIE}=stale-admin` },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ ok: false, error: { code: "gateway.fresh_session_required" } });
    expect(calls.filter((c) => c.url.includes("/admin"))).toHaveLength(0);
  });

  it("forwards an admin session to identity", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "GET",
      url: "/api/admin/users",
      headers: { cookie: `${SESSION_COOKIE}=admin` },
    });
    expect(res.statusCode).toBe(200);
    expect(calls.at(-1)?.url).toBe("http://identity/admin/users");
    expect(calls.at(-1)?.headers["x-user-id"]).toBe("u1");
  });
});

describe("gateway upstreams for ai, notify, ingest, monitor and weeks", () => {
  const cases: [string, string, string][] = [
    ["ai", "/api/ai/keys", "http://ai/keys"],
    ["notify", "/api/notify/inbox", "http://notify/inbox"],
    ["ingest", "/api/ingest/receipts", "http://ingest/receipts"],
    ["monitor", "/api/monitor/heartbeat", "http://monitor/heartbeat"],
    ["weeks", "/api/weeks/current", "http://schedule/weeks/current"],
  ];
  for (const [name, path, target] of cases) {
    it(`answers from the ${name} upstream`, async () => {
      const calls: string[] = [];
      const fetchFn = (async (url: string, init: RequestInit = {}) => {
        calls.push(url);
        const json = (b: unknown) =>
          new Response(JSON.stringify(b), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (url === "http://identity/sessions/verify") return json(session);
        return json({
          ok: true,
          data: { from: url, user: (init.headers as Record<string, string>)["x-user-id"] },
        });
      }) as unknown as typeof fetch;
      const app = await createApp(
        config,
        {},
        {
          fetch: fetchFn,
          upstreams: {
            identity: "http://identity",
            budget: "http://budget",
            schedule: "http://schedule",
            rules: "http://rules",
            ai: "http://ai",
            notify: "http://notify",
            ingest: "http://ingest",
            monitor: "http://monitor",
          },
        },
      );
      const res = await app.inject({
        method: "GET",
        url: path,
        headers: { cookie: `${SESSION_COOKIE}=good` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual({ from: target, user: "u1" });
    });
  }
});

describe("gateway routes for recurrences, sync and the admin role", () => {
  it("routes /api/recurrences to schedule and /api/sync/status to sync", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    const a = await (await app).inject({ method: "GET", url: "/api/recurrences", headers });
    const b = await (await app).inject({ method: "GET", url: "/api/sync/status", headers });
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const urls = calls.map((c) => c.url);
    expect(urls).toContain("http://schedule/recurrences");
    expect(urls).toContain("http://sync/sync/status");
  });

  it("routes the timetable sheet read and cell write to schedule", async () => {
    const { app, calls } = setup();
    const headers = { cookie: `${SESSION_COOKIE}=good` };
    const a = await (await app).inject({ method: "GET", url: "/api/timetable-sheet", headers });
    const b = await (
      await app
    ).inject({ method: "POST", url: "/api/timetable-sheet/cells", headers, payload: {} });
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const urls = calls.map((c) => c.url);
    expect(urls).toContain("http://schedule/timetable-sheet");
    expect(urls).toContain("http://schedule/timetable-sheet/cells");
  });

  it("tells identity the role from the verified session, never from the client", async () => {
    const { app, calls } = setup();
    const spoof = { "x-user-role": "admin" };
    await (
      await app
    ).inject({
      method: "GET",
      url: "/api/settings",
      headers: { cookie: `${SESSION_COOKIE}=good`, ...spoof },
    });
    await (
      await app
    ).inject({
      method: "GET",
      url: "/api/admin/incidents",
      headers: { cookie: `${SESSION_COOKIE}=admin` },
    });
    const settings = calls.find((c) => c.url === "http://identity/settings");
    const admin = calls.find((c) => c.url === "http://identity/admin/incidents");
    expect(settings?.headers["x-user-role"]).toBe("user");
    expect(admin?.headers["x-user-role"]).toBe("admin");
  });
});

describe("gateway sign-out", () => {
  it("revokes the session at identity and clears the cookie", async () => {
    const { app, calls } = setup();
    const res = await (
      await app
    ).inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { cookie: `${SESSION_COOKIE}=good` },
    });
    expect(res.statusCode).toBe(204);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toContain(`${SESSION_COOKIE}=;`);
    expect(cookie).toMatch(/Max-Age=0/i);
    expect(cookie).toMatch(/Path=\//);
    const out = calls.find((c) => c.url === "http://identity/auth/sign-out");
    expect(out?.method).toBe("POST");
    expect(JSON.parse(out?.body ?? "{}")).toEqual({ token: "good" });
  });

  it("answers 204 without a session and calls nobody", async () => {
    const { app, calls } = setup();
    const res = await (await app).inject({ method: "POST", url: "/api/auth/sign-out" });
    expect(res.statusCode).toBe(204);
    expect(String(res.headers["set-cookie"])).toContain(`${SESSION_COOKIE}=;`);
    expect(calls).toHaveLength(0);
  });

  it("answers 502 and keeps the cookie when identity cannot revoke", async () => {
    const app = createApp(
      config,
      {},
      {
        fetch: (async () => {
          throw new Error("down");
        }) as unknown as typeof fetch,
        upstreams: {
          identity: "http://identity",
          budget: "http://budget",
          schedule: "http://schedule",
          rules: "http://rules",
        },
      },
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { cookie: `${SESSION_COOKIE}=good` },
    });
    expect(res.statusCode).toBe(502);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});

describe("gateway logs", () => {
  it("never log the Google code or state of the sign-in callback", async () => {
    const logs: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logs.push(String(chunk));
        cb();
      },
    });
    const app = createApp(
      loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "info" }),
      {},
      {
        logStream,
        upstreams: {
          identity: "http://identity",
          budget: "http://budget",
          schedule: "http://schedule",
          rules: "http://rules",
        },
        fetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "/" },
          })) as unknown as typeof fetch,
      },
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/google/callback?state=STATE123&code=CODE456",
    });
    expect(res.statusCode).toBe(302);
    const all = logs.join("\n");
    expect(all).not.toContain("CODE456");
    expect(all).not.toContain("STATE123");
  });
});

describe("internal routes", () => {
  it.each([
    ["GET", "/api/internal/users"],
    ["GET", "/api/Internal/rule-terms/settings?cycleId=x"],
    ["POST", "/api/internal/rule-terms/apply"],
  ] as const)("answers 404 to %s %s without calling a service", async (method, url) => {
    const { app, calls } = setup();
    const res = await app.inject({ method, url, cookies: { [SESSION_COOKIE]: "good" } });
    expect(res.statusCode).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("service-only wake photo routes", () => {
  it.each([
    // The send time and the image of the proof come from the chat channel, never a browser.
    ["POST", "/api/wake/photos"],
    ["POST", "/api/wake/up"],
    ["POST", "/api/wake/photos/failed"],
    ["POST", "/api/ai/wake/challenges/7b0f6f58-0c52-4a3c-9a43-2a0f4b1b9a11/photo"],
    ["POST", "/api/ai/wake/challenges"],
    ["PUT", "/api/AI//wake/challenges/x/fault"],
    ["POST", "/api/notify/internal/wake/photo-requests"],
    ["POST", "/api/notify/internal/wake/replies"],
  ] as const)("answers 404 to %s %s without calling a service", async (method, url) => {
    const { app, calls } = setup();
    const res = await app.inject({ method, url, cookies: { [SESSION_COOKIE]: "good" } });
    expect(res.statusCode).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("fresh session flag", () => {
  const put = async (token: string) => {
    const { app, calls } = setup();
    await app.inject({
      method: "PUT",
      url: "/api/settings",
      cookies: { [SESSION_COOKIE]: token },
      headers: { "x-session-fresh": "true", "x-user-role": "admin" },
      payload: { key: "evidence.retention_days", value: 7 },
    });
    return calls.find((c) => c.url === "http://identity/settings")!.headers;
  };

  it("forwards it from a freshly verified session", async () => {
    expect((await put("admin"))["x-session-fresh"]).toBe("true");
  });

  it.each(["stale-admin", "good"])(
    "drops a client-supplied value for the %s session",
    async (token) => {
      expect(await put(token)).not.toHaveProperty("x-session-fresh");
    },
  );
});
