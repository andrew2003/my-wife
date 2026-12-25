import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createApp, createProductionDeps } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const KEY = "monitor.supervision_level";
const DAY_MS = 86_400_000;
const FIRST_MONDAY = Date.parse("2026-11-02T00:00:00.000Z");

const weekClosed = (index: number): EventEnvelope =>
  ({
    id: `evt-w${index}`,
    type: "week.closed",
    occurredAt: new Date(FIRST_MONDAY + (index + 1) * 7 * DAY_MS).toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: {
      weekId: `w${index}`,
      firstDay: new Date(FIRST_MONDAY + index * 7 * DAY_MS).toISOString().slice(0, 10),
      weekIndexInCycle: null,
    },
  }) as EventEnvelope;

const accept = (questionId: string): EventEnvelope =>
  ({
    id: `evt-r-${questionId}`,
    type: "notify.reply_received",
    occurredAt: new Date(FIRST_MONDAY + 60 * DAY_MS).toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: {
      questionId,
      sourceService: "monitor",
      kind: "supervision_taper",
      value: "accept",
      answeredAt: new Date(FIRST_MONDAY + 60 * DAY_MS).toISOString(),
      via: "chat",
    },
  }) as EventEnvelope;

/** Monitor as deployed, with a fake identity that stores the user's settings. */
async function setup(initial: Record<string, unknown> = {}) {
  const settings: Record<string, unknown> = { "monitor.taper_clean_weeks": 1, ...initial };
  const identity = { acceptsWrites: true };
  const published: { type: string }[] = [];
  const nats = {
    isClosed: () => false,
    publish: (_subject: string, data: string) => void published.push(JSON.parse(data)),
    jetstream: () => ({ publish: async () => undefined }),
  };
  const fetchFn = async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT" && url.endsWith("/settings")) {
      if (!identity.acceptsWrites) {
        return Response.json({ ok: false, error: { code: "x" } }, { status: 503 });
      }
      const { key, value } = JSON.parse(String(init.body)) as { key: string; value: unknown };
      settings[key] = value;
      return Response.json({ ok: true, data: { key } });
    }
    return Response.json({ ok: true, data: { values: settings } });
  };
  const deps = createProductionDeps({
    nats: nats as unknown as Parameters<typeof createProductionDeps>[0]["nats"],
    prefix: "",
    env: {},
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  const newApp = () =>
    createApp(config, { ...deps, now: () => new Date(FIRST_MONDAY + 60 * DAY_MS) });
  const app = await newApp();
  const ofType = (t: string) => published.filter((e) => e.type === t) as EventEnvelope[];
  const questions = () =>
    ofType("ask.supervision_taper").map((e) => (e.payload as { questionId: string }).questionId);
  return { app, newApp, settings, identity, ofType, questions };
}

/** Starts a camera session with a blocked camera: refused only while the camera is mandatory. */
async function startWithoutCamera(app: Awaited<ReturnType<typeof createApp>>) {
  const res = await app.inject({
    method: "POST",
    url: "/sessions/start",
    headers: { "x-user-id": "u1" },
    payload: { taskId: null, profile: "camera", deviceId: "d", cameraPermission: "blocked" },
  });
  return res.statusCode;
}

describe("an accepted supervision taper", () => {
  it("is saved as the user's level, which the next focus session uses", async () => {
    const s = await setup();
    await s.app.onWeekClosed(weekClosed(0));
    expect(s.settings[KEY]).toBeUndefined();

    await s.app.onReplyReceived(accept(s.questions()[0]!));

    // The web reads this setting to decide whether to use the camera.
    expect(s.settings[KEY]).toBe("no_camera");
    expect(s.ofType("supervision.level_changed")).toHaveLength(1);
    expect(await startWithoutCamera(s.app)).toBe(200);
  });

  it("still applies after a restart of monitor", async () => {
    const s = await setup();
    await s.app.onWeekClosed(weekClosed(0));
    await s.app.onReplyReceived(accept(s.questions()[0]!));
    expect(await startWithoutCamera(await s.newApp())).toBe(200);
  });

  it("gives way at once to a stricter level the user sets later", async () => {
    const s = await setup();
    await s.app.onWeekClosed(weekClosed(0));
    await s.app.onReplyReceived(accept(s.questions()[0]!));
    s.settings[KEY] = "full";

    expect(await startWithoutCamera(s.app)).toBe(409);
    await s.app.onWeekClosed(weekClosed(1));
    expect(s.ofType("ask.supervision_taper")[1]!.payload).toMatchObject({
      params: { from: "full", to: "no_camera" },
    });
  });

  it("stays open and unannounced until identity has saved it", async () => {
    const s = await setup();
    await s.app.onWeekClosed(weekClosed(0));
    s.identity.acceptsWrites = false;
    await expect(s.app.onReplyReceived(accept(s.questions()[0]!))).rejects.toThrow();
    expect(s.ofType("supervision.level_changed")).toEqual([]);
    expect(await startWithoutCamera(s.app)).toBe(409);

    s.identity.acceptsWrites = true;
    await s.app.onReplyReceived(accept(s.questions()[0]!));
    expect(s.settings[KEY]).toBe("no_camera");
    expect(s.ofType("supervision.level_changed")).toHaveLength(1);
  });

  it("does not skip a level when the user tightened it after the question", async () => {
    const s = await setup({ [KEY]: "no_camera" });
    await s.app.onWeekClosed(weekClosed(0));
    s.settings[KEY] = "full";

    await s.app.onReplyReceived(accept(s.questions()[0]!));

    expect(s.settings[KEY]).toBe("full");
    expect(s.ofType("supervision.level_changed")).toEqual([]);
  });
});
