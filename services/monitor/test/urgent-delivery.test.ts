/** Urgent messages reach notify over internal HTTP (spec 21 section 3). */
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { createApp, createProductionDeps, createUrgentSender } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const GAP = SETTINGS["monitor.heartbeat_missing_seconds"].default;
const CHAT = SETTINGS["monitor.urgent_chat_after_seconds"].default;
const SILENT = SETTINGS["monitor.urgent_silent_fault_after_seconds"].default;
const T0 = Date.parse("2026-11-26T03:00:00.000Z");

type Mode = "ok" | "down" | "undelivered" | "refused";
type Call = { url: string; user: string; channel: string; id: string };

function fakeNotify() {
  const calls: Call[] = [];
  const notify = {
    mode: "ok" as Mode,
    /** One message id that is refused whatever the mode. */
    refuse: undefined as string | undefined,
    calls,
    fetch: undefined as unknown as typeof fetch,
  };
  notify.fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const headers = init.headers as Record<string, string>;
    calls.push({ url, user: headers["x-user-id"]!, channel: body.channel, id: body.message.id });
    if (notify.mode === "down") throw new Error("down");
    if (notify.mode === "refused" || body.message.id === notify.refuse)
      return new Response("{}", { status: 500 });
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

describe("an urgent message that was never delivered", () => {
  async function outage(settings: Record<string, number> = {}) {
    let now = new Date(T0);
    const notify = fakeNotify();
    notify.mode = "down";
    const events: EventEnvelope[] = [];
    const app = await createApp(config, {
      now: () => now,
      publish: (e) => void events.push(e),
      readSettings: async () => settings,
      sendUrgent: createUrgentSender("http://notify:4008", notify.fetch),
    });
    const at = (sec: number) => (now = new Date(T0 + sec * 1000));
    /** A session that starts at `sec` and is then not heard from, so a ticket opens. */
    const lose = async (sec: number, deviceId: string) => {
      at(sec);
      await app.inject({
        method: "POST",
        url: "/sessions/start",
        headers: { "x-user-id": "u1" },
        payload: { taskId: null, profile: "camera", deviceId },
      });
      await app.runGapCheck(at(sec + GAP));
      return app.monitorState.tickets.all().at(-1)!;
    };
    const run = (sec: number) => app.runUrgentJob(at(sec));
    const open = async () =>
      (
        await app.inject({ method: "GET", url: "/tickets/open", headers: { "x-user-id": "u1" } })
      ).json().data.ticket as { id: string } | null;
    return { app, notify, events, lose, run, open };
  }

  it.each([
    ["the default", SILENT, {}],
    ["the user's longer", 900, { "monitor.urgent_silent_fault_after_seconds": 900 }],
  ])("is not sent past %s silence limit, and a newer one is", async (_name, limit, settings) => {
    const s = await outage(settings);
    const stale = await s.lose(0, "d1");
    expect(await s.run(GAP + limit - 1)).toEqual({ failed: [stale.id] });
    await s.app.inject({
      method: "POST",
      url: `/sessions/${stale.sessionId}/end`,
      headers: { "x-user-id": "u1" },
    });
    const fresh = await s.lose(GAP + limit, "d2");
    s.notify.mode = "ok";
    s.notify.calls.length = 0;
    expect(await s.run(GAP + limit + GAP)).toEqual({ failed: [] });
    expect(s.notify.calls.map((c) => c.id)).toEqual([
      s.app.monitorState.urgent.all().find((m) => m.ticketId === fresh.id)!.id,
    ]);
    // The stale ticket is left as it was: nothing says the user stayed silent.
    expect(stale.state).toBe("open");
    expect(s.events.filter((e) => e.type === "reason.expired")).toEqual([]);
    expect((await s.open())?.id).toBe(fresh.id);
  });

  it("stops being reported as incomplete once the silence limit passed", async () => {
    const s = await outage();
    await s.lose(0, "d1");
    expect(await s.run(GAP + SILENT)).toEqual({ failed: [] });
    expect(s.notify.calls).toEqual([]);
    expect(await s.open()).toBeNull();
  });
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

// Issue 1610: `rules` starts the silence limit when it hears of the delivery.
describe("the delivery report", () => {
  const GAP_MS = SETTINGS["monitor.urgent_min_gap_minutes"].default * 60;

  it("names the signal of the ticket, and waits while the minimum gap holds the message", async () => {
    let now = new Date(T0);
    const events: EventEnvelope[] = [];
    const app = await createApp(config, {
      now: () => now,
      publish: (e) => void events.push(e),
      // A silence limit long enough for a held message to be sent after the gap.
      readSettings: async () => ({ "monitor.urgent_silent_fault_after_seconds": 2 * GAP_MS }),
      sendUrgent: createUrgentSender("http://notify:4008", fakeNotify().fetch),
    });
    const at = (sec: number) => (now = new Date(T0 + sec * 1000));
    for (const user of ["d1", "d2"]) {
      await app.inject({
        method: "POST",
        url: "/sessions/start",
        headers: { "x-user-id": "u1" },
        payload: { taskId: null, profile: "camera", deviceId: user },
      });
      await app.runGapCheck(at((now.getTime() - T0) / 1000 + GAP));
      await app.inject({
        method: "POST",
        url: `/sessions/${app.monitorState.tickets.all().at(-1)!.sessionId}/end`,
        headers: { "x-user-id": "u1" },
      });
    }
    const [first, second] = app.monitorState.tickets.all();
    const reports = () =>
      events.flatMap((e) =>
        e.type === "urgent.sent" ? [{ ...(e.payload as object), at: e.occurredAt }] : [],
      );

    const sentAt = at(2 * GAP).toISOString();
    await app.runUrgentJob(now);
    expect(reports()).toEqual([
      { ticketId: first!.id, signalRef: first!.signalRef, channel: "web", at: sentAt },
    ]);

    const heldUntil = at(2 * GAP + GAP_MS).toISOString();
    await app.runUrgentJob(now);
    expect(reports()).toContainEqual({
      ticketId: second!.id,
      signalRef: second!.signalRef,
      channel: "web",
      at: heldUntil,
    });
  });

  it("is stored in the stream of the fault events", async () => {
    const stored: string[] = [];
    const core: string[] = [];
    const deps = createProductionDeps({
      nats: {
        publish: (to: string) => void core.push(to),
        jetstream: () => ({ publish: async (to: string) => void stored.push(to) }),
      } as unknown as Parameters<typeof createProductionDeps>[0]["nats"],
      prefix: "p",
      env: {},
    });
    await deps.publish!({
      id: "urgent-sent-t1-web",
      type: "urgent.sent",
      userId: "u1",
      occurredAt: new Date(T0).toISOString(),
      schemaVersion: 1,
      payload: { ticketId: "t1", signalRef: "s1", channel: "web" },
    } as EventEnvelope);
    expect({ stored, core }).toEqual({ stored: ["p.urgent.sent"], core: [] });
  });
});

// Issue 1610: the minimum gap delays a message; it never costs the question.
describe("a message held by the minimum gap", () => {
  const GAP_DEFAULT = SETTINGS["monitor.urgent_min_gap_minutes"].default * 60;

  async function burst(count: number, settings: Record<string, number>) {
    let now = new Date(T0);
    const notify = fakeNotify();
    const app = await createApp(config, {
      now: () => now,
      publish: () => {},
      readSettings: async () => settings,
      sendUrgent: createUrgentSender("http://notify:4008", notify.fetch),
    });
    const at = (sec: number) => (now = new Date(T0 + sec * 1000));
    const headers = { "x-user-id": "u1" };
    for (let i = 0; i < count; i++) {
      await app.inject({
        method: "POST",
        url: "/sessions/start",
        headers,
        payload: { taskId: null, profile: "camera", deviceId: `d${i}` },
      });
      await app.runGapCheck(at((now.getTime() - T0) / 1000 + GAP));
      await app.inject({
        method: "POST",
        url: `/sessions/${app.monitorState.tickets.all().at(-1)!.sessionId}/end`,
        headers,
      });
    }
    const webSends = () =>
      new Set(notify.calls.filter((c) => c.channel === "web").map((c) => c.id));
    const run = (sec: number) => app.runUrgentJob(at(sec));
    return { app, notify, run, webSends, start: count * GAP };
  }

  it.each([
    ["the default gap, in a burst", 3, {}],
    ["a huge gap set by the user", 3, { "monitor.urgent_min_gap_minutes": 1_000_000 }],
  ])("is sent in turn with %s", async (_name, count, settings) => {
    const s = await burst(count, settings);
    await s.run(s.start);
    expect(s.webSends().size).toBe(1);
    await s.run(s.start + GAP_DEFAULT - 1);
    expect(s.webSends().size).toBe(1);
    // Long past the silence limit of the later tickets.
    for (let i = 1; i < count; i++) await s.run(s.start + i * GAP_DEFAULT);
    expect(s.webSends().size).toBe(count);
    expect(s.app.monitorState.urgent.all().every((m) => m.delivered)).toBe(true);
  });

  it("is still sent when notify fails once its turn has come", async () => {
    const s = await burst(2, {});
    await s.run(s.start);
    await s.run(s.start + 1);
    s.notify.mode = "down";
    await s.run(s.start + GAP_DEFAULT);
    s.notify.mode = "ok";
    await s.run(s.start + 2 * GAP_DEFAULT);
    expect(s.app.monitorState.urgent.all().every((m) => m.delivered)).toBe(true);
  });

  it("keeps a shorter gap set by the user", async () => {
    const s = await burst(2, { "monitor.urgent_min_gap_minutes": 1 });
    await s.run(s.start);
    await s.run(s.start + 60);
    expect(s.webSends().size).toBe(2);
  });
});

// Issue 1621: a held message has an age limit, so an outage or a huge burst sends nothing stale.
describe("the age of a message held by the minimum gap", () => {
  const GAP_DEFAULT = SETTINGS["monitor.urgent_min_gap_minutes"].default * 60;
  const ANSWER = SETTINGS["fault.min_answer_hours"].default * 3600;

  async function held(settings: Record<string, number> = {}) {
    let now = new Date(T0);
    const notify = fakeNotify();
    const app = await createApp(config, {
      now: () => now,
      publish: () => {},
      readSettings: async () => settings,
      sendUrgent: createUrgentSender("http://notify:4008", notify.fetch),
    });
    const at = (sec: number) => (now = new Date(T0 + sec * 1000));
    const headers = { "x-user-id": "u1" };
    const lose = async (sec: number) => {
      at(sec);
      await app.inject({
        method: "POST",
        url: "/sessions/start",
        headers,
        payload: { taskId: null, profile: "camera", deviceId: `d${sec}` },
      });
      await app.runGapCheck(at(sec + GAP));
      const ticket = app.monitorState.tickets.all().at(-1)!;
      await app.inject({ method: "POST", url: `/sessions/${ticket.sessionId}/end`, headers });
      return ticket;
    };
    const run = (sec: number) => app.runUrgentJob(at(sec));
    const delivered = (t: { id: string }) =>
      app.monitorState.urgent.all().find((m) => m.ticketId === t.id)!.delivered;
    const first = await lose(0);
    const second = await lose(GAP);
    const start = 2 * GAP;
    // The first is sent and the second is held.
    await run(start);
    expect([delivered(first), delivered(second)]).toEqual([true, false]);
    return { app, notify, lose, run, delivered, second, start, created: GAP + GAP };
  }

  it("is not sent after notify failed for the silence limit since its turn, and a new one is", async () => {
    const s = await held();
    s.notify.mode = "down";
    const turn = s.start + GAP_DEFAULT;
    await s.run(turn);
    await s.run(turn + SILENT);
    s.notify.mode = "ok";
    s.notify.calls.length = 0;
    await s.run(turn + SILENT + 5);
    expect(s.notify.calls).toEqual([]);
    expect(s.delivered(s.second)).toBe(false);
    expect(s.second.state).toBe("open");
    const fresh = await s.lose(turn + SILENT + 5);
    await s.run(turn + SILENT + 5 + GAP);
    expect(s.delivered(fresh)).toBe(true);
  });

  it("is sent when notify recovers within the silence limit", async () => {
    const s = await held();
    s.notify.mode = "down";
    const turn = s.start + GAP_DEFAULT;
    await s.run(turn);
    s.notify.mode = "ok";
    await s.run(turn + SILENT - 1);
    expect(s.delivered(s.second)).toBe(true);
  });

  it("does not count one failure against it once the gap holds it again", async () => {
    const s = await held();
    const third = await s.lose(2 * GAP);
    const turn = s.start + GAP_DEFAULT;
    s.notify.mode = "down";
    // The second fails at its turn; the third is then delivered first.
    await s.run(turn);
    s.notify.mode = "ok";
    s.notify.refuse = s.app.monitorState.urgent.all().find((m) => m.ticketId === s.second.id)!.id;
    await s.run(turn + 5);
    s.notify.refuse = undefined;
    await s.run(turn + 10);
    await s.run(turn + 5 + GAP_DEFAULT + SILENT);
    expect([s.delivered(third), s.delivered(s.second)]).toEqual([true, true]);
  });

  it("gives up only the message at the head of the queue during an outage", async () => {
    const s = await held();
    const third = await s.lose(2 * GAP);
    const fourth = await s.lose(3 * GAP);
    await s.run(4 * GAP);
    s.notify.mode = "down";
    const turn = s.start + GAP_DEFAULT;
    await s.run(turn);
    await s.run(turn + SILENT);
    s.notify.mode = "ok";
    await s.run(turn + SILENT + 5);
    await s.run(turn + SILENT + 5 + GAP_DEFAULT);
    expect([s.second, third, fourth].map(s.delivered)).toEqual([false, true, true]);
  });

  it("does not count the time of a pause as failing", async () => {
    const s = await held();
    const turn = s.start + GAP_DEFAULT;
    s.notify.mode = "down";
    await s.run(turn);
    s.app.monitorState.breaks.add({
      id: "b1",
      userId: "u1",
      sessionId: s.second.sessionId,
      kind: "manual",
      startedAt: new Date(T0 + (turn + 5) * 1000).toISOString(),
      allowedUntil: new Date(T0 + (turn + SILENT) * 1000).toISOString(),
      endedAt: null,
    });
    await s.run(turn + 10);
    await s.run(turn + SILENT + 5);
    s.notify.mode = "ok";
    await s.run(turn + SILENT + 10);
    expect(s.delivered(s.second)).toBe(true);
  });

  it.each([
    ["by default", {}],
    ["with a shorter answer time set", { "fault.min_answer_hours": 1 }],
    ["with a longer answer time set", { "fault.min_answer_hours": 1000 }],
  ])("is not sent at the default shortest answer time of a fault, %s", async (_name, settings) => {
    const late = await held(settings);
    await late.run(late.created + ANSWER);
    expect(late.delivered(late.second)).toBe(false);
    const inTime = await held(settings);
    await inTime.run(inTime.created + ANSWER - 1);
    expect(inTime.delivered(inTime.second)).toBe(true);
  });
});

// Issue 1610: a very short silence limit must not make a question too old to ask.
describe("a silence limit shorter than the job tick", () => {
  it.each([1, 90])("still sends the message when the limit is %i s", async (limit) => {
    let now = new Date(T0);
    const notify = fakeNotify();
    const events: EventEnvelope[] = [];
    const app = await createApp(config, {
      now: () => now,
      publish: (e) => void events.push(e),
      readSettings: async () => ({ "monitor.urgent_silent_fault_after_seconds": limit }),
      sendUrgent: createUrgentSender("http://notify:4008", notify.fetch),
    });
    const at = (sec: number) => (now = new Date(T0 + sec * 1000));
    await app.inject({
      method: "POST",
      url: "/sessions/start",
      headers: { "x-user-id": "u1" },
      payload: { taskId: null, profile: "camera", deviceId: "d" },
    });
    await app.runGapCheck(at(GAP));
    const expired = () => events.filter((e) => e.type === "reason.expired");

    await app.runUrgentJob(at(GAP + limit + 5));
    expect(notify.calls.map((c) => c.channel)).toEqual(["web"]);
    // The silence limit after the delivery is still the user's.
    await app.runUrgentJob(at(GAP + 2 * limit + 4));
    expect(expired()).toEqual([]);
    await app.runUrgentJob(at(GAP + 2 * limit + 5));
    expect(expired()).toHaveLength(1);
  });
});
