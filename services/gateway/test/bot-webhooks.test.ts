import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { loadConfig } from "@my-wife/config";
import { createApp } from "../src/index";

type Call = { url: string; headers: Record<string, string>; body: string };

function build() {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    return new Response('{"type":1}', { headers: { "content-type": "application/json" } });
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
        notify: "http://notify",
      },
      logStream: new Writable({
        write: (chunk, _enc, done) => (logs.push(String(chunk)), done()),
      }),
    },
  );
  return { app, calls, logs };
}

describe("chat bot webhooks through the gateway", () => {
  it.each(["telegram", "discord"])(
    "forwards a %s webhook without a session, byte for byte",
    async (channel) => {
      const { app, calls, logs } = build();
      // Discord signs the exact bytes, so the spacing must survive.
      const body = '{ "type" : 1 }';
      const res = await app.inject({
        method: "POST",
        url: `/api/notify/webhooks/${channel}/Secret_path-1`,
        headers: {
          "content-type": "application/json",
          "x-signature-ed25519": "ab",
          "x-signature-timestamp": "12",
          "x-telegram-bot-api-secret-token": "Secret_path-1",
          "x-user-id": "spoofed",
          cookie: "mw_session=abc",
        },
        payload: body,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ type: 1 });
      expect(calls).toEqual([
        {
          url: `http://notify/webhooks/${channel}/Secret_path-1`,
          body,
          headers: {
            "content-type": "application/json",
            "x-signature-ed25519": "ab",
            "x-signature-timestamp": "12",
            "x-telegram-bot-api-secret-token": "Secret_path-1",
          },
        },
      ]);
      expect(logs.join("")).not.toContain("Secret_path-1");
      await app.close();
    },
  );

  it("keeps every other notify route behind the session", async () => {
    const { app, calls } = build();
    for (const url of [
      "/api/notify/channels/telegram",
      "/api/notify/webhooks/email/abc",
      "/api/notify/webhooks/telegram/a/b",
    ]) {
      const res = await app.inject({ method: "POST", url, payload: {} });
      expect(res.statusCode).toBe(401);
    }
    expect(calls).toHaveLength(0);
    await app.close();
  });
});
