/** Urgent messages reach notify over internal HTTP (spec 21 section 3). */
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createProductionDeps, createUrgentSender } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const CHAT = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const T0 = Date.parse("2026-11-26T03:00:00.000Z");

type Mode = "ok" | "down" | "undelivered" | "refused";
type Call = { url: string; user: string; channel: string; id: string };

function fakeNotify() {
  const calls: Call[] = [];
  const notify = { mode: "ok" as Mode, calls, fetch: undefined as unknown as typeof fetch };
  notify.fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const headers = init.headers as Record<string, string>;
    calls.push({ url, user: headers["x-user-id"]!, channel: body.channel, id: body.message.id });
    if (notify.mode === "down") throw new Error("down");
    if (notify.mode === "refused") return new Response("{}", { status: 500 });
    return new Response(
      JSON.stringify({ ok: true, data: { delivered: notify.mode !== "undelivered" } }),
    );
  }) as typeof fetch;
  return notify;
}

async function ticketed(notify: ReturnType<typeof fakeNotify>) {
  let now = new Date(T0);
  const events: EventEnvelope[] = [];
  const app = await createApp(config, {
    now: () => now,
    publish: (e) => void events.push(e),
    sendUrgent: createUrgentSender("http://notify:4008", notify.fetch),
  });
  await app.inject({
    method: "POST",
    url: "/sessions/start",
    headers: { "x-user-id": "u1" },
    payload: { taskId: null, profile: "camera", deviceId: "d" },
  });
  const run = (sec: number) => app.runUrgentJob((now = new Date(T0 + sec * 1000)));
  now = new Date(T0 + GAP * 1000);
  await app.runGapCheck(now);
  const ticket = () => app.monitorState.tickets.all()[0]!;
  const sentEvents = () =>
    events.flatMap((e) =>
      e.type === "urgent.sent" ? [(e.payload as { channel: string }).channel] : [],
    );
  return { run, ticket, sentEvents };
}

describe("urgent delivery through notify", () => {
  it("delivers the web stage, then the chat stage, and escalates the ticket", async () => {
    const notify = fakeNotify();
    const s = await ticketed(notify);
    expect(await s.run(GAP)).toEqual({ failed: [] });
    expect(await s.run(GAP + CHAT)).toEqual({ failed: [] });
    expect(await s.run(GAP + CHAT + 5)).toEqual({ failed: [] });
    expect(s.ticket().state).toBe("escalated");
    expect(s.sentEvents()).toEqual(["web", "chat"]);
    const id = notify.calls[0]!.id;
    const url = "http://notify:4008/internal/messages";
    expect(notify.calls).toEqual([
      { url, user: "u1", channel: "web", id },
      { url, user: "u1", channel: "chat", id },
    ]);
  });

  it.each(["down", "undelivered", "refused"] as const)(
    "does not count a message while notify is %s, and retries it",
    async (mode) => {
      const notify = fakeNotify();
      notify.mode = mode;
      const s = await ticketed(notify);
      const failed = [s.ticket().id];
      expect(await s.run(GAP)).toEqual({ failed });
      expect(await s.run(GAP + CHAT)).toEqual({ failed });
      expect(s.sentEvents()).toEqual([]);
      expect(s.ticket().state).toBe("open");
      notify.mode = "ok";
      await s.run(GAP + CHAT + 5);
      await s.run(GAP + CHAT + 10);
      await s.run(GAP + CHAT + 15);
      expect(s.sentEvents()).toEqual(["web", "chat"]);
      expect(notify.calls).toHaveLength(4);
    },
  );
});

describe("monitor in production", () => {
  const nats = { isClosed: () => false, publish: () => {}, jetstream: () => ({}) };
  const sender = async (env: Record<string, string>) => {
    const fetchFn = vi.fn(async (_url: string | URL | Request) => {
      return new Response(JSON.stringify({ ok: true, data: { delivered: true } }));
    });
    const deps = createProductionDeps({
      nats: nats as unknown as Parameters<typeof createProductionDeps>[0]["nats"],
      prefix: "p",
      env,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await deps.sendUrgent!(
      {
        id: "urgent-t1",
        class: "urgent",
        message: { key: "monitor.urgent.no_face", params: {} },
        locale: "vi",
        sourceService: "monitor",
        isWakeUp: false,
        createdAt: new Date(T0).toISOString(),
      },
      { userId: "u1", channel: "web" },
    );
    return String(fetchFn.mock.calls[0]![0]);
  };

  it("sends urgent messages to NOTIFY_URL", async () => {
    expect(await sender({ NOTIFY_URL: "http://notify:9" })).toBe(
      "http://notify:9/internal/messages",
    );
  });

  it("defaults to the local notify port", async () => {
    expect(await sender({})).toBe("http://localhost:4008/internal/messages");
  });
});
