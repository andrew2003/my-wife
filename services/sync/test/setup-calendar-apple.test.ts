import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { AppleConnectResponseSchema } from "@my-wife/contracts";
import { createApp, InMemoryAppleCredentialStore, InMemoryChosenProviders } from "../src/index";

const KEY = "k".repeat(32);
const NOW = new Date("2026-12-17T03:00:00Z");
const APPLE_ID = "user@example.test";
const PASSWORD = "abcd-efgh-ijkl-mnop";
const HOME = "https://p12-caldav.icloud.com:443/123/calendars/";

type Call = { url: string; method: string; auth: string; body: string };

function fakeICloud(opts: { status?: Partial<Record<string, number>>; home?: string } = {}) {
  const calls: Call[] = [];
  const state = { status: { ...opts.status } };
  const xml = (body: string) =>
    new Response(`<?xml version="1.0"?><multistatus xmlns="DAV:">${body}</multistatus>`, {
      status: 207,
    });
  const fetchFn = async (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown },
  ) => {
    const method = init.method ?? "GET";
    const auth = init.headers?.Authorization ?? "";
    calls.push({ url, method, auth, body: String(init.body ?? "") });
    const forced = state.status[method];
    if (forced) return new Response("no", { status: forced });
    if (auth !== `Basic ${Buffer.from(`${APPLE_ID}:${PASSWORD}`).toString("base64")}`)
      return new Response("unauthorized", { status: 401 });
    if (method === "PROPFIND" && url === "https://caldav.icloud.com/")
      return xml(
        `<response><propstat><prop><current-user-principal xmlns="DAV:"><href xmlns="DAV:">/123/principal/</href></current-user-principal></prop></propstat></response>`,
      );
    if (method === "PROPFIND")
      return xml(
        `<d:response xmlns:d="DAV:"><c:calendar-home-set xmlns:c="urn:ietf:params:xml:ns:caldav"><d:href>${opts.home ?? HOME}</d:href></c:calendar-home-set></d:response>`,
      );
    return new Response(null, { status: 201 });
  };
  return { fetchFn, calls, state };
}

async function setup(icloud = fakeICloud(), consent = true) {
  const credentials = new InMemoryAppleCredentialStore(KEY);
  const chosen = new InMemoryChosenProviders();
  const logs: string[] = [];
  const logStream = new PassThrough();
  logStream.on("data", (c) => logs.push(String(c)));
  const app = await createApp(loadConfig({ SESSION_SECRET: KEY, LOG_LEVEL: "debug" }), {
    logStream,
    chosenProviders: chosen,
    appleSetup: {
      fetch: icloud.fetchFn,
      credentials,
      hasConsent: async () => consent,
      now: () => NOW,
    },
  });
  const bodies: string[] = [];
  const connect = async (
    payload: unknown = { appleId: APPLE_ID, appPassword: PASSWORD },
    headers: Record<string, string> = { "x-user-id": "u1" },
  ) => {
    const res = await app.inject({
      method: "POST",
      url: "/sync/link/apple",
      headers,
      payload: payload as object,
    });
    bodies.push(res.body);
    return { status: res.statusCode, body: AppleConnectResponseSchema.parse(res.json()) };
  };
  return { credentials, chosen, connect, logs, bodies, icloud };
}

const code = (r: { body: { ok: boolean; error?: { code: string } } }) =>
  r.body.ok ? undefined : r.body.error?.code;

describe("Apple Calendar from first-time setup", () => {
  it("creates the My Wife calendar, writes a test event and connects (criterion 2)", async () => {
    const t = await setup();
    const res = await t.connect();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, data: { connected: true } });
    const calendar = "https://p12-caldav.icloud.com/123/calendars/my-wife/";
    const made = t.icloud.calls.find((c) => c.method === "MKCALENDAR")!;
    expect(made.url).toBe(calendar);
    expect(made.body).toContain("<d:displayname>My Wife</d:displayname>");
    const put = t.icloud.calls.find((c) => c.method === "PUT")!;
    expect(put.url.startsWith(calendar)).toBe(true);
    expect(put.body).toContain("BEGIN:VEVENT");
    expect(put.body).toContain("DTSTART:20261217T030000Z");
    expect(await t.credentials.load("u1")).toEqual({
      appleId: APPLE_ID,
      appPassword: PASSWORD,
      calendarUrl: calendar,
    });
  });

  it("adds apple to the chosen calendars only when it connected", async () => {
    const t = await setup();
    await t.connect({ appleId: APPLE_ID, appPassword: "wrong-pass-word-here" });
    expect(await t.chosen.list("u1")).toEqual([]);
    await t.connect();
    expect(await t.chosen.list("u1")).toEqual(["apple"]);
  });

  it("refuses wrong credentials and stores nothing (criterion 3)", async () => {
    const t = await setup();
    const res = await t.connect({ appleId: APPLE_ID, appPassword: "wrong-pass-word-here" });
    expect(res.status).toBe(422);
    expect(code(res)).toBe("invalid_credentials");
    expect(t.credentials.rawRow("u1")).toBeUndefined();
    expect(t.icloud.calls.map((c) => c.method)).toEqual(["PROPFIND"]);
    expect(t.bodies.join("") + t.logs.join("")).not.toContain("wrong-pass-word-here");
  });

  it.each(["MKCALENDAR", "PUT"])(
    "says when %s fails, stores nothing and allows a retry (criterion 4)",
    async (method) => {
      const t = await setup(fakeICloud({ status: { [method]: 500 } }));
      const res = await t.connect();
      expect(res.status).toBe(502);
      expect(code(res)).toBe("test_event_failed");
      expect(t.credentials.rawRow("u1")).toBeUndefined();
      t.icloud.state.status = {};
      expect((await t.connect()).body.ok).toBe(true);
    },
  );

  it("accepts a calendar that already exists", async () => {
    const t = await setup(fakeICloud({ status: { MKCALENDAR: 405 } }));
    expect((await t.connect()).body.ok).toBe(true);
  });

  it("reports an unreachable iCloud apart from wrong credentials", async () => {
    const t = await setup(fakeICloud({ status: { PROPFIND: 503 } }));
    const res = await t.connect();
    expect(res.status).toBe(502);
    expect(code(res)).toBe("apple_unavailable");
    expect(t.credentials.rawRow("u1")).toBeUndefined();
  });

  it.each(["https://evil.test/c/", "http://p12-caldav.icloud.com/c/", "https://xicloud.com/c/"])(
    "never sends the password to %s",
    async (home) => {
      const t = await setup(fakeICloud({ home }));
      expect(code(await t.connect())).toBe("apple_unavailable");
      expect(t.icloud.calls.every((c) => c.url.startsWith("https://caldav.icloud.com/"))).toBe(
        true,
      );
      expect(t.credentials.rawRow("u1")).toBeUndefined();
    },
  );

  it("needs the apple_calendar_sync consent and makes no call without it", async () => {
    const t = await setup(fakeICloud(), false);
    const res = await t.connect();
    expect(res.status).toBe(403);
    expect(code(res)).toBe("consent_required");
    expect(t.icloud.calls).toEqual([]);
  });

  it("rejects a missing user or a malformed body", async () => {
    const t = await setup();
    expect((await t.connect(undefined, {})).status).toBe(401);
    for (const bad of [{}, { appleId: "a:b@x.test", appPassword: "p" }, { appleId: APPLE_ID }]) {
      expect((await t.connect(bad)).status).toBe(400);
    }
    expect(t.icloud.calls).toEqual([]);
  });

  it("keeps the password encrypted and out of responses and logs (criterion 5)", async () => {
    const t = await setup();
    await t.connect();
    const basic = Buffer.from(`${APPLE_ID}:${PASSWORD}`).toString("base64");
    for (const seen of [t.credentials.rawRow("u1")!, t.bodies.join(""), t.logs.join("")]) {
      expect(seen).not.toContain(PASSWORD);
      expect(seen).not.toContain(basic);
    }
  });
});
