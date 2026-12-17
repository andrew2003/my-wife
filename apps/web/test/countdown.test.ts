import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { SessionCountdownView } from "../components/session-countdown";
import {
  createCountdown,
  followSessionClock,
  formatRemaining,
  loadActiveSession,
  remainingSeconds,
  type Ticker,
  type VisibilitySource,
} from "../lib/countdown";

const END = Date.parse("2026-11-26T08:50:00.000Z");

function fake(startMs: number) {
  let now = startMs;
  let cb: (() => void) | null = null;
  let stopped = false;
  const ticker: Ticker = (fn) => {
    cb = fn;
    return () => void (stopped = true);
  };
  return {
    clock: { now: () => now },
    ticker,
    advance(seconds: number) {
      for (let i = 0; i < seconds; i++) {
        now += 1000;
        cb?.();
      }
    },
    skip(ms: number) {
      now += ms;
    },
    jump(ms: number) {
      now += ms;
      cb?.();
    },
    isStopped: () => stopped,
  };
}

describe("remainingSeconds", () => {
  it("is end minus now, rounded up, never negative", () => {
    expect(remainingSeconds(END, END - 90_500)).toBe(91);
    expect(remainingSeconds(END, END)).toBe(0);
    expect(remainingSeconds(END, END + 5000)).toBe(0);
  });
  it("formats mm:ss and h:mm:ss", () => {
    expect(formatRemaining(0)).toBe("00:00");
    expect(formatRemaining(125)).toBe("02:05");
    expect(formatRemaining(3725)).toBe("1:02:05");
  });
});

describe("createCountdown", () => {
  it("shows the remaining time from the stored end time on the first render", () => {
    const f = fake(END - 600_000);
    const seen: number[] = [];
    createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      onTick: (s) => seen.push(s),
    });
    expect(seen).toEqual([600]);
  });

  it("with a fake clock, advancing N seconds shows remaining minus N", () => {
    const f = fake(END - 600_000);
    const seen: number[] = [];
    createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      onTick: (s) => seen.push(s),
    });
    f.advance(7);
    expect(seen.at(-1)).toBe(593);
  });

  it("is correct after a reload mid-session and after a run of missed ticks", () => {
    const f = fake(END - 120_000);
    const seen: number[] = [];
    createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      onTick: (s) => seen.push(s),
    });
    expect(seen[0]).toBe(120);
    f.jump(45_000);
    expect(seen.at(-1)).toBe(75);
  });

  it("corrects the client clock with the server offset", () => {
    const f = fake(END - 600_000 + 30_000);
    const seen: number[] = [];
    createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      serverOffsetMs: -30_000,
      onTick: (s) => seen.push(s),
    });
    expect(seen[0]).toBe(600);
  });

  it("reports the end once and stops the ticker", () => {
    const f = fake(END - 2000);
    let ended = 0;
    const c = createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      onTick: () => {},
      onEnd: () => void ended++,
    });
    f.advance(5);
    expect(ended).toBe(1);
    expect(f.isStopped()).toBe(true);
    c.stop();
  });
});

describe("a countdown with no time left", () => {
  // A worker stopped while its script is still loading leaves that request pending for ever.
  it("shows zero and reports the end without ever starting the ticker", () => {
    const f = fake(END + 1000);
    let started = 0;
    let ended = 0;
    const seen: number[] = [];
    const c = createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: (fn) => {
        started++;
        return f.ticker(fn);
      },
      onTick: (s) => seen.push(s),
      onEnd: () => void ended++,
    });
    expect(started).toBe(0);
    expect(seen).toEqual([0]);
    expect(ended).toBe(1);
    c.stop();
  });
});

describe("SessionCountdownView", () => {
  it("renders the time and a localized label in both locales", () => {
    const html = renderToStaticMarkup(
      createElement(SessionCountdownView, { locale: "en", remaining: 125 }),
    );
    expect(html).toContain("02:05");
    expect(html).toContain(en["countdown.label"]);
    expect(vi["countdown.label"]).toBeTruthy();
  });
});

describe("hidden tab", () => {
  function fakeVisibility() {
    let cb: (() => void) | null = null;
    let unsubscribed = false;
    const source: VisibilitySource = {
      subscribe: (fn) => {
        cb = fn;
        return () => void (unsubscribed = true);
      },
    };
    return { source, show: () => cb?.(), isUnsubscribed: () => unsubscribed };
  }

  it("is within one second of server time after 5 hidden minutes with no ticks", () => {
    const f = fake(END - 600_000);
    const v = fakeVisibility();
    const seen: number[] = [];
    createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      visibility: v.source,
      onTick: (s) => seen.push(s),
    });
    // five minutes pass while the tab is hidden and the ticker is throttled: no callbacks
    const before = seen.length;
    f.skip(300_000);
    expect(seen.length).toBe(before);
    v.show();
    expect(seen.at(-1)).toBe(300);
  });

  it("resyncs the server offset on becoming visible when the client clock drifted", async () => {
    const f = fake(END - 600_000);
    const v = fakeVisibility();
    const seen: number[] = [];
    createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      visibility: v.source,
      // the client clock slipped 4s ahead of the server while hidden
      resync: async () => -4000,
      onTick: (s) => seen.push(s),
    });
    f.skip(304_000); // client now = server + 4s; server remaining = 300s
    v.show();
    expect(seen.at(-1)).toBe(296); // immediate refresh from the stale offset
    await Promise.resolve();
    await Promise.resolve();
    expect(seen.at(-1)).toBe(300);
  });

  it("ignores a failed resync and unsubscribes on stop", async () => {
    const f = fake(END - 600_000);
    const v = fakeVisibility();
    const seen: number[] = [];
    const c = createCountdown({
      endsAtMs: END,
      clock: f.clock,
      ticker: f.ticker,
      visibility: v.source,
      resync: async () => null,
      onTick: (s) => seen.push(s),
    });
    f.skip(300_000);
    v.show();
    await Promise.resolve();
    await Promise.resolve();
    expect(seen.at(-1)).toBe(300);
    c.stop();
    expect(v.isUnsubscribed()).toBe(true);
  });
});

describe("the running session of a task", () => {
  const view = (over: object) => ({
    ok: true,
    data: {
      session: {
        id: "s1",
        taskId: "t1",
        startedAt: new Date(END - 25 * 60_000).toISOString(),
        durationMinutes: 25,
        endedAt: null,
        plannedEndAt: new Date(END).toISOString(),
        remainingSeconds: 600,
        phase: "work",
        monitoringPaused: false,
        pause: null,
        break: null,
        serverNow: new Date(END + 60_000).toISOString(),
        ...over,
      },
    },
  });
  const load = (body: unknown) =>
    loadActiveSession("t1", { now: () => END + 60_000 }, async () => Response.json(body));

  it("ends at the server time plus the remaining seconds", async () => {
    expect(await load(view({}))).toEqual({
      id: "s1",
      endsAtMs: END + 660_000,
      serverOffsetMs: 0,
      remainingSeconds: 600,
      pause: null,
    });
  });
  it("stays frozen while paused, although the planned end has passed", async () => {
    const pause = {
      startedAt: new Date(END - 60_000).toISOString(),
      endsAt: new Date(END + 300_000).toISOString(),
    };
    const session = (await load(view({ pause })))!;
    const seen: number[] = [];
    let ticking = false;
    followSessionClock({
      session,
      read: async () => null,
      onChange: () => {},
      onTick: (s) => seen.push(s),
      clock: { now: () => END + 60_000 },
      ticker: () => ((ticking = true), () => {}),
      delay: () => () => {},
    });
    expect(seen).toEqual([600]);
    expect(ticking).toBe(false);
  });
  it("is null for an off-contract session", async () => {
    expect(await load({ ok: true, data: { session: { id: "s1" } } })).toBeNull();
  });
});
