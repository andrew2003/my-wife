import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  HeartbeatRequestSchema,
  PAUSE_SESSION_ERROR_CODES,
  RESUME_SESSION_ERROR_CODES,
} from "@my-wife/contracts";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import { FocusSessionView } from "../components/focus-session-view";
import {
  countSince,
  finishEarly,
  giveReason,
  leaveWithReason,
  loadFocusSession,
  pauseSession,
  pomodoroPercent,
  resumeSession,
  ringFraction,
  urgentSecondsLeft,
  type FocusSession,
} from "../lib/focus-session";
import { createCameraMonitor, httpHeartbeatSender } from "../lib/camera-monitor";
import { createFrameGuardedFetch } from "../lib/frame-guard";
import { createCountdown, followSessionClock } from "../lib/countdown";

const SID = "0190a0a0-0000-7000-8000-000000000001";
const START = Date.parse("2026-11-28T08:00:00.000Z");
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const sessionBody = (serverNowMs: number) => ({
  ok: true,
  data: {
    session: {
      id: SID,
      taskId: "0190a0a0-0000-7000-8000-000000000002",
      startedAt: new Date(START).toISOString(),
      durationMinutes: 25,
      endedAt: null,
      plannedEndAt: new Date(START + 25 * 60_000).toISOString(),
      serverNow: new Date(serverNowMs).toISOString(),
      remainingSeconds: Math.max(0, Math.ceil((START + 25 * 60_000 - serverNowMs) / 1000)),
      pause: null,
      phase: "work",
      monitoringPaused: false,
      break: {
        kind: "break",
        startedAt: new Date(START + 25 * 60_000).toISOString(),
        endsAt: new Date(START + 30 * 60_000).toISOString(),
        remainingSeconds: 300,
      },
    },
  },
});

/** A session view at `serverNowMs`; a pause freezes the clock with `left` seconds to go. */
const viewBody = (over: Record<string, unknown>) => {
  const body = sessionBody(START);
  return { ok: true, data: { session: { ...body.data.session, break: null, ...over } } };
};
const PAUSE = {
  startedAt: new Date(START + 10 * 60_000).toISOString(),
  endsAt: new Date(START + 15 * 60_000).toISOString(),
};
const pausedBody = (serverNowMs: number) =>
  viewBody({ serverNow: new Date(serverNowMs).toISOString(), remainingSeconds: 900, pause: PAUSE });

/** Fake clock, ticker, visibility and one-shot timer for the session clock. */
function fakeTime(startMs: number) {
  let now = startMs;
  let tick: (() => void) | null = null;
  let visible: () => void = () => {};
  let timer: { fn: () => void; ms: number } | null = null;
  return {
    clock: { now: () => now },
    ticker: (fn: () => void) => ((tick = fn), () => void (tick = null)),
    visibility: { subscribe: (cb: () => void) => ((visible = cb), () => {}) },
    delay: (fn: () => void, ms: number) => ((timer = { fn, ms }), () => void (timer = null)),
    advance(ms: number) {
      now += ms;
      tick?.();
    },
    ticking: () => tick !== null,
    show: () => visible(),
    timerMs: () => timer?.ms ?? null,
    async fire() {
      const t = timer!;
      timer = null;
      now += t.ms;
      t.fn();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const SESSION: FocusSession = {
  id: SID,
  startedAtMs: START,
  endsAtMs: START + 25 * 60_000,
  remainingSeconds: 25 * 60,
  pause: null,
  durationMinutes: 25,
  phase: "work",
  breakMinutes: 5,
  serverOffsetMs: 0,
};

describe("ring and pomodoro maths", () => {
  it("ring fraction is the remaining share of the work time", () => {
    expect(ringFraction(1500, 25)).toBe(1);
    expect(ringFraction(750, 25)).toBeCloseTo(0.5);
    expect(ringFraction(0, 25)).toBe(0);
    expect(ringFraction(9999, 25)).toBe(1);
  });
  it("pomodoro progress is the elapsed share of the work phase", () => {
    expect(pomodoroPercent(1200, 25)).toBe(20);
    expect(pomodoroPercent(1500, 25)).toBe(0);
    expect(pomodoroPercent(0, 25)).toBe(100);
  });
  it("urgent seconds left counts down to the answer deadline and stops at zero", () => {
    expect(urgentSecondsLeft(START + 60_000, START)).toBe(60);
    expect(urgentSecondsLeft(START, START + 5000)).toBe(0);
  });
  it("counts only items inside the session", () => {
    const at = (ms: number) => ({ occurredAt: new Date(ms).toISOString() });
    expect(countSince([at(START - 1), at(START), at(START + 5)], START)).toBe(2);
  });
});

describe("loading the session", () => {
  it("measures the server offset from the response clock", async () => {
    let t = START;
    const clock = { now: () => t };
    const doFetch = vi.fn(async () => {
      t += 200;
      return json(200, sessionBody(START + 5000));
    });
    const s = await loadFocusSession(SID, clock, doFetch);
    expect(doFetch).toHaveBeenCalledWith(`/api/sessions/${SID}`, { cache: "no-store" });
    expect(s?.endsAtMs).toBe(START + 25 * 60_000);
    expect(s?.remainingSeconds).toBe(1495);
    expect(s?.breakMinutes).toBe(5);
    // the server is 5000 ms ahead of the device mid-point (START + 100)
    expect(s?.serverOffsetMs).toBe(4900);
  });
  it("makes no request when there is no session id", async () => {
    const doFetch = vi.fn(async () => json(404, { ok: false }));
    expect(await loadFocusSession("", undefined, doFetch)).toBeNull();
    expect(doFetch).not.toHaveBeenCalled();
    expect(en["focus.empty"]).toBeTruthy();
    expect(vi_["focus.empty"]).toBeTruthy();
  });
  it("takes the end from the remaining time, not from plannedEndAt, and keeps the pause", async () => {
    const s = await loadFocusSession(SID, undefined, async () =>
      json(200, pausedBody(START + 60 * 60_000)),
    );
    expect(s?.pause).toEqual({ endsAtMs: START + 15 * 60_000 });
    expect(s?.remainingSeconds).toBe(900);
    expect(s?.endsAtMs).toBe(START + 60 * 60_000 + 900_000);
    expect(s?.phase).toBe("work");
  });
  it("is null on failure or a bad body", async () => {
    expect(await loadFocusSession(SID, undefined, async () => json(404, { ok: false }))).toBeNull();
    expect(await loadFocusSession(SID, undefined, async () => json(200, { ok: true }))).toBeNull();
    expect(
      await loadFocusSession(SID, undefined, async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
  });
});

describe("session actions", () => {
  const ok = () => json(200, { ok: true, data: {} });
  const clock = { now: () => START + 10 * 60_000 };
  it("pause posts to the schedule route without a body and returns the paused view", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) =>
      json(200, pausedBody(START + 10 * 60_000)),
    );
    const res = await pauseSession(SID, f, clock);
    expect(f.mock.calls.map((c) => c[0])).toEqual([`/api/sessions/${SID}/pause`]);
    expect(f.mock.calls[0]![1]).toEqual({ method: "POST" });
    expect(res.ok && res.session.pause).toEqual({ endsAtMs: START + 15 * 60_000 });
    expect(res.ok && res.session.remainingSeconds).toBe(900);
  });
  it("resume posts to the schedule route and the end follows the returned view", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) =>
      json(
        200,
        viewBody({
          serverNow: new Date(START + 12 * 60_000).toISOString(),
          remainingSeconds: 900,
          pause: null,
          plannedEndAt: new Date(START + 27 * 60_000).toISOString(),
        }),
      ),
    );
    const res = await resumeSession(SID, f, { now: () => START + 12 * 60_000 });
    expect(f.mock.calls.map((c) => c[0])).toEqual([`/api/sessions/${SID}/resume`]);
    expect(f.mock.calls[0]![1]).toEqual({ method: "POST" });
    if (!res.ok) throw new Error("resume refused");
    expect(res.session.endsAtMs).toBe(START + 12 * 60_000 + 900_000);
    const t = fakeTime(START + 12 * 60_000);
    const seen: number[] = [];
    followSessionClock({
      session: res.session,
      read: async () => null,
      onChange: () => {},
      onTick: (n) => seen.push(n),
      ...t,
    });
    t.advance(7000);
    expect(seen).toEqual([900, 893]);
  });
  it.each(PAUSE_SESSION_ERROR_CODES)("a 409 %s pause shows focus.pause_refused", async (code) => {
    const res = await pauseSession(SID, async () => json(409, { ok: false, error: { code } }));
    expect(res).toEqual({ ok: false, messageKey: "focus.pause_refused" });
  });
  it.each(RESUME_SESSION_ERROR_CODES)("a 409 %s resume shows focus.action_failed", async (code) => {
    const res = await resumeSession(SID, async () => json(409, { ok: false, error: { code } }));
    expect(res).toEqual({ ok: false, messageKey: "focus.action_failed" });
  });
  it("a pause that never reached the server or returned no view reports a failure", async () => {
    const failed = { ok: false, messageKey: "focus.action_failed" };
    const offline = async (): Promise<Response> => {
      throw new Error("offline");
    };
    expect(await pauseSession(SID, offline)).toEqual(failed);
    expect(await resumeSession(SID, offline)).toEqual(failed);
    expect(await pauseSession(SID, async () => json(200, { ok: true, data: {} }))).toEqual(failed);
  });
  it("a failed or refused reason post reports false so the ticket stays open", async () => {
    const TICKET = "0190a0a0-0000-7000-8000-0000000000aa";
    expect(await giveReason(TICKET, "water", async () => json(409, { ok: false }))).toBe(false);
    expect(
      await giveReason(TICKET, "water", async () => {
        throw new Error("offline");
      }),
    ).toBe(false);
    const f = vi.fn(async (_u: string, _i?: RequestInit) => ok());
    expect(await giveReason(TICKET, "water", f)).toBe(true);
    expect(f.mock.calls[0]![0]).toBe("/api/monitor/reasons");
  });
  it("finish early stops the work session and the monitoring session", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => ok());
    expect(await finishEarly(SID, f)).toBe(true);
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      `/api/sessions/${SID}/stop`,
      `/api/monitor/sessions/${SID}/end`,
    ]);
  });
  it("finish early sends no content type without a body, which a server rejects", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => ok());
    await finishEarly(SID, f);
    for (const [, init] of f.mock.calls) {
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).has("content-type")).toBe(false);
    }
  });
  it("leave sends the reason first when a ticket is open, then ends", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => ok());
    const TICKET = "0190a0a0-0000-7000-8000-0000000000aa";
    expect(await leaveWithReason(SID, { kind: "restroom", ticketId: TICKET }, f)).toBe(true);
    const calls = f.mock.calls;
    expect(calls[0]![0]).toBe("/api/monitor/reasons");
    expect(JSON.parse(String(calls[0]![1]?.body))).toEqual({ ticketId: TICKET, kind: "restroom" });
    expect(calls).toHaveLength(3);
  });
  it("leave without a ticket just ends the session", async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => ok());
    await leaveWithReason(SID, { kind: "water", ticketId: null }, f);
    expect(f).toHaveBeenCalledTimes(2);
  });
});

const baseProps = {
  locale: "en" as const,
  session: SESSION,
  remainingSeconds: 750,
  fraction: 0.5,
  pomodoroPercent: 50,
  distractions: 2,
  faults: 1,
  paused: false,
  urgent: null,
  camera: createElement("div", { "data-testid": "camera-slot" }),
  extras: createElement("div", { "data-testid": "extras-slot" }),
  onPause: () => {},
  onResume: () => {},
  onFinish: () => {},
  onLeave: () => {},
  onFullscreen: () => {},
  onReason: () => {},
};
const render = (over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(FocusSessionView, { ...baseProps, ...over }));

describe("FocusSessionView", () => {
  it("shows the ring, the timer, counts, the privacy note and the camera panel", () => {
    const html = render();
    expect(html).toContain('role="timer"');
    expect(html).toContain("12:30");
    expect(html).toContain(en["focus.privacy"]);
    expect(html).toContain('data-testid="camera-slot"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("stroke-dashoffset");
    expect(html).toContain(en["focus.distractions"]);
    expect(html).toContain(en["focus.faults"]);
  });
  it("renders in Vietnamese", () => {
    expect(render({ locale: "vi" })).toContain(vi_["focus.privacy"]);
  });
  it("offers pause, finish early and leave; resume replaces pause while paused", () => {
    const html = render();
    expect(html).toContain(en["focus.pause"]);
    expect(html).toContain(en["focus.finish"]);
    expect(html).toContain(en["focus.leave"]);
    expect(html).toContain(en["focus.fullscreen"]);
    const paused = render({ paused: true });
    expect(paused).toContain(en["focus.resume"]);
    expect(paused).not.toContain(`>${en["focus.pause"]}<`);
  });
  it("shows the urgent prompt with the deadline and the reason buttons", () => {
    const html = render({ urgent: { ticketId: "t", secondsLeft: 45 } });
    expect(html).toContain('role="alert"');
    expect(html).toContain("00:45");
    expect(html).toContain(en["focus.reason.restroom"]);
    expect(render()).not.toContain('role="alert"');
  });
  it("labels the break phase", () => {
    expect(render({ session: { ...SESSION, phase: "break" } })).toContain(en["focus.phase.break"]);
  });
  it("never renders a video or an image outside the camera slot", () => {
    expect(render()).not.toMatch(/<img|<video|<canvas/);
  });
});

describe("paused clock", () => {
  const load = async (serverNowMs: number, t: { clock: { now(): number } }) =>
    (await loadFocusSession(SID, t.clock, async () => json(200, pausedBody(serverNowMs))))!;

  it("keeps the same number while time passes and runs no ticker", async () => {
    const t = fakeTime(START + 11 * 60_000);
    const session = await load(START + 11 * 60_000, t);
    const seen: number[] = [];
    followSessionClock({
      session,
      read: async () => null,
      onChange: () => {},
      onTick: (n) => seen.push(n),
      ...t,
    });
    t.advance(60_000);
    t.advance(60_000);
    expect(t.ticking()).toBe(false);
    expect(seen).toEqual([900]);
    expect(ringFraction(seen[0]!, session.durationMinutes)).toBeCloseTo(0.6);
  });
  it("reads the session again once the pause ends on the server clock", async () => {
    // the device is two minutes behind the server
    const t = fakeTime(START + 9 * 60_000);
    const session = await load(START + 11 * 60_000, t);
    const running = { ...session, pause: null, endsAtMs: START + 30 * 60_000 };
    const changes: FocusSession[] = [];
    let reads = 0;
    followSessionClock({
      session,
      read: async () => (reads++ === 0 ? session : running),
      onChange: (s) => changes.push(s),
      onTick: () => {},
      ...t,
    });
    expect(t.timerMs()).toBe(4 * 60_000);
    await t.fire();
    expect(changes).toEqual([]);
    // still paused for the server: it is asked again shortly
    await t.fire();
    expect(changes).toEqual([running]);
  });
  it("reads the session again when the tab becomes visible", async () => {
    const t = fakeTime(START);
    const running = { ...SESSION };
    const paused = { ...SESSION, pause: { endsAtMs: START + 300_000 } };
    const changes: FocusSession[] = [];
    let next: FocusSession = running;
    followSessionClock({
      session: running,
      read: async () => next,
      onChange: (s) => changes.push(s),
      onTick: () => {},
      ...t,
    });
    // rounding of the remaining seconds alone is no change
    next = { ...running, endsAtMs: running.endsAtMs + 900 };
    t.show();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes).toEqual([]);
    next = paused;
    t.show();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes).toEqual([paused]);
  });
});

describe("hidden tab", () => {
  it("the countdown shows the right number after a hidden period", () => {
    let now = START;
    let tick: () => void = () => {};
    let onVisible: () => void = () => {};
    const seen: number[] = [];
    createCountdown({
      endsAtMs: START + 600_000,
      clock: { now: () => now },
      ticker: (fn) => ((tick = fn), () => {}),
      visibility: { subscribe: (cb) => ((onVisible = cb), () => {}) },
      onTick: (s) => seen.push(s),
    });
    now += 300_000;
    onVisible();
    expect(seen.at(-1)).toBe(300);
    now += 1000;
    tick();
    expect(seen.at(-1)).toBe(299);
  });
  it("heartbeats keep leaving from the ticker while the tab is hidden, then report tab_away", () => {
    let now = START;
    let tick: () => void = () => {};
    let hide: (h: boolean) => void = () => {};
    const sent: string[] = [];
    const m = createCameraMonitor({
      sessionId: SID,
      heartbeatEverySeconds: 10,
      clock: { now: () => now },
      ticker: (fn) => ((tick = fn), () => {}),
      onVisibility: (cb) => ((hide = cb), () => {}),
      grabFrame: () => ({ data: new Uint8Array(4) }),
      analyzer: { analyze: () => [] },
      send: async (b) => void sent.push(b),
    });
    m.start();
    hide(true);
    for (let i = 0; i < 25; i++) {
      now += 1000;
      tick();
    }
    expect(sent.length).toBe(2);
    hide(false);
    now += 10_000;
    tick();
    const events = sent.flatMap((b) => HeartbeatRequestSchema.parse(JSON.parse(b)).events);
    expect(sent.length).toBe(3);
    expect(events.some((e) => e.type === "tab_away")).toBe(true);
  });
});

describe("video never leaves the device", () => {
  it("a fake-camera run through the guarded sender sends JSON heartbeats only", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      requests.push({ url, body: init?.body });
      return new Response("{}");
    }) as unknown as typeof fetch;
    let now = START;
    let tick: () => void = () => {};
    const frame = new Uint8Array(4096).map((_, i) => (i * 7) % 256);
    const m = createCameraMonitor({
      sessionId: SID,
      heartbeatEverySeconds: 5,
      clock: { now: () => now },
      ticker: (fn) => ((tick = fn), () => {}),
      grabFrame: () => ({ data: frame }),
      analyzer: { analyze: () => [] },
      send: httpHeartbeatSender(createFrameGuardedFetch(fakeFetch)),
    });
    m.start();
    for (let i = 0; i < 20; i++) {
      now += 1000;
      tick();
    }
    await Promise.resolve();
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      expect(r.url).toBe("/api/monitor/heartbeat");
      expect(typeof r.body).toBe("string");
    }
  });
  it("the screen sources never record, encode or upload camera data", () => {
    for (const f of [
      "../components/focus-session-screen.tsx",
      "../components/focus-session-view.tsx",
      "../lib/focus-session.ts",
    ]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src).not.toMatch(/MediaRecorder|toDataURL|toBlob|captureStream|FormData/);
    }
  });
});

describe("locale catalogs", () => {
  it("both catalogs define every focus key; the privacy note says nothing is stored", () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("focus."));
    expect(keys.length).toBeGreaterThan(15);
    for (const k of keys) expect(Object.keys(vi_)).toContain(k);
    expect(en["focus.privacy"]).toMatch(/device/i);
    expect(en["focus.privacy"]).toMatch(/stored/i);
  });
});
