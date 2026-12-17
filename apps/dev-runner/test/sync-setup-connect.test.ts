import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { InMemoryAppleCredentialStore } from "@my-wife/sync";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
let runner: Runner | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await runner?.stop();
  runner = undefined;
});

const post = (url: string, user: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "x-user-id": user, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const icloud = async (url: string, init: { method?: string }) => {
  if (init.method !== "PROPFIND") return new Response(null, { status: 201 });
  const tag = url === "https://caldav.icloud.com/" ? "current-user-principal" : "calendar-home-set";
  return new Response(`<${tag}><href>/123/</href></${tag}>`, { status: 207 });
};

describe("setup calendar connect in the dev runner", () => {
  it("connects Apple after the consent is granted and reports it", async () => {
    runner = await startAll(config, {
      ephemeralPorts: true,
      env: {},
      sync: { fetch: icloud, apple: new InMemoryAppleCredentialStore(config.sessionSecret) },
    });
    const body = { appleId: "user@example.test", appPassword: "abcd-efgh-ijkl-mnop" };
    const connect = () => post(`${runner!.urls.sync}/sync/link/apple`, "u1", body);
    expect((await connect()).status).toBe(403);
    const granted = await post(`${runner.urls.identity}/consents`, "u1", {
      kind: "apple_calendar_sync",
      textVersion: 1,
    });
    expect(granted.status).toBe(200);
    expect((await connect()).status).toBe(200);
    const status = await fetch(`${runner.urls.sync}/sync/calendar/status`, {
      headers: { "x-user-id": "u1" },
    });
    expect(
      ((await status.json()) as { data: { apple: { connected: boolean } } }).data.apple,
    ).toMatchObject({ connected: true });
  });

  it("offers Google sign-in when the OAuth client is configured", async () => {
    runner = await startAll(config, {
      ephemeralPorts: true,
      env: {
        GOOGLE_CLIENT_ID: "dummy",
        GOOGLE_CLIENT_SECRET: "dummy",
        WEB_URL: "http://localhost:3100",
      },
    });
    await post(`${runner.urls.identity}/consents`, "u1", { kind: "google_sync", textVersion: 1 });
    const res = await post(`${runner.urls.sync}/sync/link/start`, "u1", { target: "calendar" });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { authorizationUrl: string } };
    expect(new URL(data.authorizationUrl).searchParams.get("redirect_uri")).toBe(
      "http://localhost:3100/api/sync/link/google/callback",
    );
  });

  const consent = (user: string, kind: string) =>
    post(`${runner!.urls.identity}/consents`, user, { kind, textVersion: 1 });

  /** Every address requested in this process; the runner's own services are on 127.0.0.1. */
  const outside = () => {
    const spy = vi.spyOn(globalThis, "fetch");
    return () =>
      spy.mock.calls.map(([url]) => String(url)).filter((u) => !u.startsWith("http://127.0.0.1"));
  };

  it("connects Google offline once the consent is granted", async () => {
    const calls = outside();
    runner = await startAll(config, { ephemeralPorts: true, env: {} });
    const start = () => post(`${runner!.urls.sync}/sync/link/start`, "u1", { target: "calendar" });
    expect((await start()).status).toBe(403);
    await consent("u1", "google_sync");
    const res = await start();
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { authorizationUrl: string } };
    // The stand-in for Google's screen sends the browser straight back.
    const back = new URL(data.authorizationUrl);
    expect(back.origin).toBe("http://localhost:3100");
    expect(back.pathname).toBe("/api/sync/link/google/callback");
    const done = await fetch(`${runner.urls.sync}/sync/link/google/callback${back.search}`, {
      headers: { "x-user-id": "u1" },
      redirect: "manual",
    });
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe(
      "/onboarding?step=3&calendar=google&result=connected",
    );
    expect(calls()).toEqual([]);
  });

  it("connects Apple without sending the typed password anywhere", async () => {
    const calls = outside();
    runner = await startAll(config, { ephemeralPorts: true, env: {} });
    await consent("u1", "apple_calendar_sync");
    const res = await post(`${runner.urls.sync}/sync/link/apple`, "u1", {
      appleId: "user@example.test",
      appPassword: "abcd-efgh-ijkl-mnop",
    });
    expect(res.status).toBe(200);
    expect(calls()).toEqual([]);
  });
});
