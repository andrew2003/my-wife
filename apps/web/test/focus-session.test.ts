import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  HeartbeatRequestSchema,
  PAUSE_SESSION_ERROR_CODES,
  RESUME_SESSION_ERROR_CODES,
} from "@my-wife/contracts";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import {
  analysisHeld,
  signalRows,
  blockPercent,
  giveReason,
  loadFocusSession,
  pauseSession,
  resumeSession,
  ringFraction,
  SESSION_READ_TIMEOUT_MS,
  stillOpen,
  urgentSecondsLeft,
  type FocusSession,
} from "../lib/focus-session";
import { createCameraMonitor, httpHeartbeatSender } from "../lib/camera-monitor";
import { createFrameGuardedFetch } from "../lib/frame-guard";
import { createCountdown, followSessionClock } from "../lib/countdown";
import {
  cameraView,
  cardNumbers,
  clockHalt,
  focusState,
  stateView,
  timerPicture,
} from "../lib/focus-screen";
import { endSoundAction } from "../lib/end-sound";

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
  taskId: "0190a0a0-0000-7000-8000-000000000002",
  pomodoroIndex: 1,
  pomodoroCount: 3,
  startedAtMs: START,
  endsAtMs: START + 25 * 60_000,
  remainingSeconds: 25 * 60,
  pause: null,
  durationMinutes: 25,
  phase: "work",
  breakMinutes: 5,
  monitoringPaused: false,
  serverOffsetMs: 0,
};

describe("ring and pomodoro maths", () => {
  it("ring fraction is the remaining share of the work time", () => {
    expect(ringFraction(1500, 25)).toBe(1);
    expect(ringFraction(750, 25)).toBeCloseTo(0.5);
    expect(ringFraction(0, 25)).toBe(0);
    expect(ringFraction(9999, 25)).toBe(1);
  });
  it("block progress is the finished pomodoros plus the elapsed part of this one", () => {
    expect(blockPercent(1, 3, 1500, 25)).toBe(0);
    expect(blockPercent(1, 3, 750, 25)).toBe(17);
    expect(blockPercent(2, 3, 1500, 25)).toBe(33);
    expect(blockPercent(3, 3, 0, 25)).toBe(100);
    expect(blockPercent(1, 1, 0, 25)).toBe(100);
  });
  it("urgent seconds left counts down to the answer deadline and stops at zero", () => {
    expect(urgentSecondsLeft(START + 60_000, START)).toBe(60);
    expect(urgentSecondsLeft(START, START + 5000)).toBe(0);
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
    expect(doFetch).toHaveBeenCalledWith(`/api/sessions/${SID}`, {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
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

describe("a reload of a paused or on-break session", () => {
  const reload = async (over: Record<string, unknown>) => {
    const f = vi.fn(async () => json(200, viewBody(over)));
    const session = await loadFocusSession(SID, { now: () => START }, f);
    expect(session).not.toBeNull();
    return session!;
  };

  it("holds the analysis of a paused session before and after the clock is followed", async () => {
    const s = await reload({ remainingSeconds: 900, pause: PAUSE, monitoringPaused: true });
    expect(analysisHeld(s, 0)).toBe(true);
    expect(analysisHeld(s, 900)).toBe(true);
  });
  it("holds the analysis when the server says monitoring is paused", async () => {
    const s = await reload({ remainingSeconds: 900, pause: null, monitoringPaused: true });
    expect(s.monitoringPaused).toBe(true);
    expect(analysisHeld(s, 900)).toBe(true);
  });
  it("holds the analysis of a session on its break", async () => {
    const s = await reload({ phase: "break", remainingSeconds: 0, monitoringPaused: true });
    expect(analysisHeld(s, 0)).toBe(true);
  });
  it("analyses a running session once its remaining time is known", async () => {
    const s = await reload({ remainingSeconds: 900, pause: null, monitoringPaused: false });
    expect(analysisHeld(s, 900)).toBe(false);
  });
  it("shows a reloaded pause as the paused state", async () => {
    const s = await reload({ remainingSeconds: 900, pause: PAUSE, monitoringPaused: true });
    expect(focusState({ session: s, away: false })).toBe("paused");
  });
  it("keeps a reloaded pause halted while the urgent prompt is open", async () => {
    const s = await reload({ remainingSeconds: 900, pause: PAUSE, monitoringPaused: true });
    expect(focusState({ session: s, away: true })).toBe("away");
    expect(clockHalt(s)).toBe("paused");
    expect(stateView("away", true, clockHalt(s)).actions).toEqual(["resume", "leave"]);
  });
  it("reads the camera card of a reloaded pause from the open signal", async () => {
    const s = await reload({ remainingSeconds: 900, pause: PAUSE, monitoringPaused: true });
    const halt = clockHalt(s);
    // A reloaded page has no running camera: nothing is measured yet.
    const card = (signal: "no_face" | "tab_away") => ({
      view: cameraView({
        state: "away",
        halt,
        signal,
        reduced: false,
        live: false,
        presence: "unknown",
      }).chip,
      present: signalRows({
        running: true,
        held: analysisHeld(s, 0),
        halt,
        signal,
        cameraRunning: false,
        modelReady: false,
        presence: "present",
        tabVisible: true,
      }).presence,
    });
    expect(card("no_face")).toEqual({ view: "focus.camera.none", present: "no" });
    expect(card("tab_away")).toEqual({ view: "focus.camera.paused", present: "unknown" });
  });
});

describe("signal rows while the analysis is held", () => {
  const live = {
    running: true,
    cameraRunning: true,
    modelReady: true,
    presence: "present" as const,
  };
  it("shows both rows as not measured for a reloaded paused session", async () => {
    const f = vi.fn(async () =>
      json(200, viewBody({ remainingSeconds: 900, pause: PAUSE, monitoringPaused: true })),
    );
    const s = (await loadFocusSession(SID, { now: () => START }, f))!;
    expect(signalRows({ ...live, held: analysisHeld(s, 900), tabVisible: true })).toEqual({
      presence: "unknown",
      tabOpen: "unknown",
    });
  });
  it("shows both rows as not measured for a session on break", async () => {
    const f = vi.fn(async () => json(200, viewBody({ phase: "break", remainingSeconds: 0 })));
    const s = (await loadFocusSession(SID, { now: () => START }, f))!;
    expect(signalRows({ ...live, held: analysisHeld(s, 0), tabVisible: true })).toEqual({
      presence: "unknown",
      tabOpen: "unknown",
    });
  });
  it("measures both rows while the analysis runs", () => {
    expect(signalRows({ ...live, held: false, tabVisible: false })).toEqual({
      presence: "yes",
      tabOpen: "no",
    });
  });
});

describe("the end of a pomodoro on an open screen", () => {
  const END = SESSION.endsAtMs;
  /** What the server answers from the planned end on. */
  const BREAK: FocusSession = { ...SESSION, phase: "break", remainingSeconds: 0 };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const follow = (session: FocusSession, answers: (FocusSession | null)[]) => {
    const t = fakeTime(END - 2000);
    const changes: FocusSession[] = [];
    const read = vi.fn(async () => (answers.length > 1 ? answers.shift()! : answers[0]!));
    const followed = followSessionClock({
      session,
      read,
      onChange: (s) => changes.push(s),
      onTick: () => {},
      ...t,
    });
    return { t, changes, read, followed };
  };

  it("reads at zero and reports the break although its end is within 1 s", async () => {
    const { t, changes, read } = follow(SESSION, [BREAK]);
    t.advance(1000);
    expect(read).not.toHaveBeenCalled();
    t.advance(1000);
    await flush();
    expect(changes).toEqual([BREAK]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(t.timerMs()).toBeNull();
  });
  it("asks again after a second while the server still has time left", async () => {
    const almost = { ...SESSION, remainingSeconds: 1, endsAtMs: END + 500 };
    const { t, changes } = follow(SESSION, [almost, BREAK]);
    t.advance(2000);
    await flush();
    expect(changes).toEqual([]);
    expect(t.timerMs()).toBe(1000);
    await t.fire();
    expect(changes).toEqual([BREAK]);
  });
  it("asks again five seconds after a failed read, until the server answers", async () => {
    const { t, changes, read } = follow(SESSION, [null, null, BREAK]);
    t.advance(2000);
    await flush();
    expect(t.timerMs()).toBe(5000);
    await t.fire();
    expect(t.timerMs()).toBe(5000);
    await t.fire();
    expect(changes).toEqual([BREAK]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(t.timerMs()).toBeNull();
  });
  it("stops asking once stopped during the wait", async () => {
    const { t, changes, followed } = follow(SESSION, [null, BREAK]);
    t.advance(2000);
    await flush();
    followed.stop();
    expect(t.timerMs()).toBeNull();
    expect(changes).toEqual([]);
  });
  it("reads nothing for a session followed from zero", async () => {
    const { t, read } = follow({ ...BREAK, endsAtMs: END - 2000 }, [BREAK]);
    t.advance(60_000);
    await flush();
    expect(read).not.toHaveBeenCalled();
    expect(t.timerMs()).toBeNull();
  });
  it("reports one change when the tab turns visible at the same moment", async () => {
    const { t, changes } = follow(SESSION, [BREAK]);
    t.advance(2000);
    t.show();
    await flush();
    expect(changes).toEqual([BREAK]);
  });
});

describe("the break picture", () => {
  const onBreak: FocusSession = { ...SESSION, phase: "break", remainingSeconds: 0 };

  it("stands at the full next pomodoro with a full ring and the finished part on the bar", () => {
    // the session ran 25 minutes; the setting of the next one is 30
    expect(timerPicture(onBreak, 0, 30)).toEqual({ clockSeconds: 1800, fraction: 1, percent: 33 });
  });
  it("follows the clock while working and shows the full length without a running session", () => {
    expect(timerPicture(SESSION, 750, 30)).toEqual({
      clockSeconds: 750,
      fraction: 0.5,
      percent: 17,
    });
    expect(timerPicture(null, 0, 30)).toEqual({ clockSeconds: 1800, fraction: 1, percent: 0 });
    expect(timerPicture({ ...SESSION, phase: "done", unworkedSeconds: 0 }, 0, 30)).toEqual({
      clockSeconds: 1800,
      fraction: 1,
      percent: 33,
    });
  });
  it.each([
    [1, 3, "2 / 3"],
    [2, 3, "3 / 3"],
    [3, 3, "3 / 3"],
    [1, 1, "1 / 1"],
  ])("names the next pomodoro after %i of %i", (pomodoroIndex, pomodoroCount, text) => {
    const session = { ...onBreak, pomodoroIndex, pomodoroCount };
    expect(cardNumbers("break", session, null, null).pomodoroText).toBe(text);
    expect(cardNumbers("away", session, null, null).pomodoroText).toBe(text);
  });
});

describe("end sound on a session change", () => {
  const onBreak: FocusSession = { ...SESSION, phase: "break", remainingSeconds: 0 };
  it.each([
    ["schedules while working", SESSION, true, "schedule"],
    ["lets the tone play on into the break", onBreak, true, "keep"],
    ["cancels on a pause", { ...SESSION, pause: { endsAtMs: START } }, true, "cancel"],
    ["cancels on an early stop", { ...SESSION, phase: "done" as const }, true, "cancel"],
    ["cancels without a session", null, true, "cancel"],
    ["cancels with the switch off", SESSION, false, "cancel"],
    ["cancels with the switch off in the break", onBreak, false, "cancel"],
  ])("%s", (_name, session, on, action) => {
    expect(endSoundAction(session, on)).toBe(action);
  });
});

describe("a session changed elsewhere, noticed on an open screen", () => {
  const POLL = 15_000;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** What the server answers for a session finished early or stopped elsewhere. */
  const DONE: FocusSession = { ...SESSION, phase: "done", remainingSeconds: 0, endsAtMs: START };
  const PAUSED: FocusSession = {
    ...SESSION,
    remainingSeconds: 900,
    pause: { endsAtMs: START + 5 * 60_000 },
  };
  const follow = (
    session: FocusSession,
    read: () => Promise<FocusSession | null>,
    startMs = START,
  ) => {
    const t = fakeTime(startMs);
    const changes: FocusSession[] = [];
    const seen: number[] = [];
    const followed = followSessionClock({
      session,
      read,
      onChange: (s) => changes.push(s),
      onTick: (n) => seen.push(n),
      pollMs: POLL,
      ...t,
    });
    return { t, changes, seen, followed };
  };
  /** Advances the ticker second by second. */
  const run = async (t: ReturnType<typeof fakeTime>, seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      t.advance(1000);
      await flush();
    }
  };

  it("reports the end of a running session once, after the poll time and not before", async () => {
    const read = vi.fn(async () => DONE);
    const { t, changes } = follow(SESSION, read);
    await run(t, 14);
    expect(read).not.toHaveBeenCalled();
    await run(t, 1);
    expect(changes).toEqual([DONE]);
    await run(t, 30);
    expect(changes).toEqual([DONE]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reports the end of a paused session", async () => {
    const read = vi.fn(async () => DONE);
    const { t, changes } = follow(PAUSED, read);
    expect(read).not.toHaveBeenCalled();
    expect(t.timerMs()).toBe(POLL);
    await t.fire();
    expect(changes).toEqual([DONE]);
    expect(t.timerMs()).toBeNull();
  });

  it("changes nothing for an unchanged running session and reads it again", async () => {
    const read = vi.fn(async () => SESSION);
    const { t, changes, seen } = follow(SESSION, read);
    await run(t, 30);
    expect(read).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([]);
    expect(seen.at(-1)).toBe(25 * 60 - 30);
    expect(t.ticking()).toBe(true);
  });

  it("changes nothing for an unchanged paused session and reads it again", async () => {
    const read = vi.fn(async () => PAUSED);
    const { t, changes, seen } = follow(PAUSED, read);
    await t.fire();
    expect(t.timerMs()).toBe(POLL);
    await t.fire();
    expect(read).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([]);
    expect(seen).toEqual([900]);
  });

  it("goes on after a failed read and tries again at the next poll", async () => {
    let calls = 0;
    const read = vi.fn(async () => {
      if (calls++ === 0) throw new Error("offline");
      return DONE;
    });
    const { t, changes, seen } = follow(SESSION, read);
    await run(t, 16);
    expect(changes).toEqual([]);
    expect(seen.at(-1)).toBe(25 * 60 - 16);
    await run(t, 14);
    expect(changes).toEqual([DONE]);
  });

  it("tries a paused session again at the next poll after a failed read", async () => {
    const answers = [null, DONE];
    const { t, changes } = follow(PAUSED, async () => answers.shift()!);
    await t.fire();
    expect(changes).toEqual([]);
    expect(t.timerMs()).toBe(POLL);
    await t.fire();
    expect(changes).toEqual([DONE]);
  });

  it("starts no second read while one is in flight", async () => {
    let answer: (s: FocusSession) => void = () => {};
    const read = vi.fn(() => new Promise<FocusSession>((r) => (answer = r)));
    const { t, changes } = follow(SESSION, read);
    await run(t, 45);
    t.show();
    expect(read).toHaveBeenCalledTimes(1);
    answer(DONE);
    await flush();
    expect(changes).toEqual([DONE]);
  });

  it("drops an answer that arrives after stop", async () => {
    let answer: (s: FocusSession) => void = () => {};
    const read = vi.fn(() => new Promise<FocusSession>((r) => (answer = r)));
    const { t, changes, followed } = follow(SESSION, read);
    await run(t, 15);
    followed.stop();
    answer(DONE);
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([]);
  });

  it("still reads a pause at its end when that is before the next poll", async () => {
    const running = { ...SESSION, endsAtMs: START + 30 * 60_000 };
    const answers = [PAUSED, running];
    const { t, changes } = follow(
      PAUSED,
      async () => answers.shift()!,
      START + 5 * 60_000 - 20_000,
    );
    expect(t.timerMs()).toBe(POLL);
    await t.fire();
    expect(t.timerMs()).toBe(5000);
    await t.fire();
    expect(changes).toEqual([running]);
  });

  it("reads nothing extra without a poll time", async () => {
    const read = vi.fn(async () => SESSION);
    const t = fakeTime(START);
    followSessionClock({ session: SESSION, read, onChange: () => {}, onTick: () => {}, ...t });
    await run(t, 60);
    followSessionClock({ session: PAUSED, read, onChange: () => {}, onTick: () => {}, ...t });
    // the pause end, a minute closer by now
    expect(t.timerMs()).toBe(4 * 60_000);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not poll from zero on: the end reads take over", async () => {
    const almost = { ...SESSION, remainingSeconds: 1, endsAtMs: START + 25 * 60_000 + 500 };
    const read = vi.fn(async () => almost);
    const { t } = follow(SESSION, read, SESSION.endsAtMs - 1000);
    t.advance(30_000);
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(t.timerMs()).toBe(1000);
  });

  it("does not poll a session followed from zero", async () => {
    const onBreak: FocusSession = { ...SESSION, phase: "break", remainingSeconds: 0 };
    const read = vi.fn(async () => onBreak);
    const { t } = follow({ ...onBreak, endsAtMs: START }, read);
    await run(t, 60);
    expect(read).not.toHaveBeenCalled();
  });
});

/** Replaces the platform timeout with a signal the test fires; fake timers do not drive it. */
function stubTimeout() {
  const pending: { ms: number; abort: () => void }[] = [];
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    pending.push({ ms, abort: () => controller.abort(new DOMException("", "TimeoutError")) });
    return controller.signal;
  });
  return {
    /** Lets the timeout of the oldest unfinished read pass. */
    async pass() {
      const next = pending.shift();
      expect(next?.ms).toBe(SESSION_READ_TIMEOUT_MS);
      next?.abort();
      await new Promise((r) => setTimeout(r, 0));
    },
    restore: () => spy.mockRestore(),
  };
}

/** A request that only ends when its signal aborts. */
const hung = (signal?: AbortSignal | null) =>
  new Promise<Response>((_resolve, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason)),
  );

describe("a session read that gets no full answer", () => {
  const POLL = 15_000;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const DONE_BODY = viewBody({
    remainingSeconds: 0,
    phase: "done",
    endedAt: new Date(START + 60_000).toISOString(),
  });
  const PAUSED: FocusSession = {
    ...SESSION,
    remainingSeconds: 900,
    pause: { endsAtMs: START + 5 * 60_000 },
  };
  /** Follows `session` with the real loader; the first read hangs, later ones get `later`. */
  const follow = (session: FocusSession, later: unknown, startMs = START) => {
    const timeout = stubTimeout();
    const t = fakeTime(startMs);
    let calls = 0;
    const doFetch = vi.fn((_url: string, init?: RequestInit) =>
      calls++ === 0 ? hung(init?.signal) : Promise.resolve(json(200, later)),
    );
    const changes: FocusSession[] = [];
    const seen: number[] = [];
    const followed = followSessionClock({
      session,
      read: () => loadFocusSession(SID, t.clock, doFetch),
      onChange: (s) => changes.push(s),
      onTick: (n) => seen.push(n),
      pollMs: POLL,
      ...t,
    });
    const run = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        t.advance(1000);
        await flush();
      }
    };
    const stop = () => {
      followed.stop();
      timeout.restore();
    };
    return { t, timeout, doFetch, changes, seen, run, stop };
  };

  it("has a limit of 5 seconds", () => {
    expect(SESSION_READ_TIMEOUT_MS).toBe(5000);
  });

  it("gives up a hung poll, keeps counting and reads again at the next poll", async () => {
    const f = follow(SESSION, DONE_BODY);
    await f.run(20);
    await f.timeout.pass();
    expect(f.changes).toEqual([]);
    expect(f.seen.at(-1)).toBe(25 * 60 - 20);
    await f.run(9);
    expect(f.doFetch).toHaveBeenCalledTimes(1);
    await f.run(1);
    expect(f.doFetch).toHaveBeenCalledTimes(2);
    expect(f.changes.map((s) => s.phase)).toEqual(["done"]);
    f.stop();
  });

  it("returns null when the headers arrive and the body never does", async () => {
    const timeout = stubTimeout();
    const read = loadFocusSession(SID, undefined, async (_url, init) => {
      const body = new ReadableStream({
        start(stream) {
          init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    });
    await flush();
    await timeout.pass();
    expect(await read).toBeNull();
    timeout.restore();
  });

  it.each(["break", "done"])("reads again 5 s after a hung read at zero (%s)", async (phase) => {
    const almost = { ...SESSION, remainingSeconds: 1, endsAtMs: START + 25 * 60_000 };
    const later = viewBody({ remainingSeconds: 0, phase });
    const f = follow(almost, later, almost.endsAtMs - 1000);
    await f.run(1);
    expect(f.doFetch).toHaveBeenCalledTimes(1);
    await f.timeout.pass();
    expect(f.t.timerMs()).toBe(5000);
    await f.t.fire();
    expect(f.changes.map((s) => s.phase)).toEqual([phase]);
    f.stop();
  });

  it("starts no second read on tab visible while one hangs, then polls again", async () => {
    const f = follow(SESSION, DONE_BODY);
    await f.run(15);
    f.t.show();
    await flush();
    expect(f.doFetch).toHaveBeenCalledTimes(1);
    await f.timeout.pass();
    await f.run(15);
    expect(f.doFetch).toHaveBeenCalledTimes(2);
    expect(f.changes.map((s) => s.phase)).toEqual(["done"]);
    f.stop();
  });

  it.each([
    ["the next poll", START, 15_000],
    ["the pause end", START + 5 * 60_000 - 20_000, 5000],
  ])("goes on with a paused session until %s", async (_name, startMs, nextMs) => {
    const f = follow(PAUSED, DONE_BODY, startMs);
    await f.t.fire();
    expect(f.t.timerMs()).toBeNull();
    await f.timeout.pass();
    expect(f.t.timerMs()).toBe(nextMs);
    await f.t.fire();
    expect(f.changes.map((s) => s.phase)).toEqual(["done"]);
    f.stop();
  });
});

describe("a late answer to an action", () => {
  it("speaks only to the session it was sent for, while that one is open", () => {
    expect(stillOpen({ id: SID, ended: false }, SID)).toBe(true);
    expect(stillOpen({ id: SID, ended: true }, SID)).toBe(false);
    expect(stillOpen({ id: "another", ended: false }, SID)).toBe(false);
    expect(stillOpen(null, SID)).toBe(false);
  });
});
