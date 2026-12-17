import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

type Call = { url: string; headers: Record<string, string>; body: string };
const SECRET = "inbound-secret-value-0001";
const PATH = "/api/ingest/webhook/inbound-email";

function build() {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    return new Response('{"ok":false}', {
      status: 422,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const app = createApp(
    loadConfig({ SESSION_SECRET: "x".repeat(32) }),
    {},
    {
      fetch: fetchFn,
      upstreams: {
        identity: "http://identity",
        budget: "http://budget",
        schedule: "http://schedule",
        rules: "http://rules",
        ingest: "http://ingest",
      },
      logStream: new Writable({
        write: (chunk, _enc, done) => (logs.push(String(chunk)), done()),
      }),
    },
  );
  return { app, calls, logs };
}

describe("inbound email webhook through the gateway", () => {
  it("forwards the mail and the secret to ingest without a session", async () => {
    const { app, calls, logs } = build();
    const body = JSON.stringify({ toAddress: "u-a@in.example.test", rawBase64: "eA==" });
    const res = await app.inject({
      method: "POST",
      url: PATH,
      headers: {
        "content-type": "application/json",
        "x-ingest-secret": SECRET,
        "x-user-id": "spoofed",
        cookie: "mw_session=abc",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(422);
    expect(calls).toEqual([
      {
        url: "http://ingest/webhook/inbound-email",
        headers: { "content-type": "application/json", "x-ingest-secret": SECRET },
        body,
      },
    ]);
    expect(logs.join("")).not.toContain(SECRET);
  });

  it("accepts a mail of the maximum size", async () => {
    const { app, calls } = build();
    const res = await app.inject({
      method: "POST",
      url: PATH,
      headers: { "content-type": "application/json", "x-ingest-secret": SECRET },
      payload: JSON.stringify({ rawBase64: "a".repeat(Math.ceil((1048576 * 4) / 3)) }),
    });
    expect(res.statusCode).toBe(422);
    expect(calls).toHaveLength(1);
  });

  it("forwards nothing without the secret header", async () => {
    const { app, calls } = build();
    const res = await app.inject({ method: "POST", url: PATH, payload: {} });
    expect(res.statusCode).toBe(401);
    expect(calls).toEqual([]);
  });

  it("still needs a session for the other ingest routes", async () => {
    const { app, calls } = build();
    const res = await app.inject({ method: "GET", url: "/api/ingest/forwarding/address" });
    expect(res.statusCode).toBe(401);
    expect(calls).toEqual([]);
  });
});
