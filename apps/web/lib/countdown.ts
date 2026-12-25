import { SessionViewSchema } from "@my-wife/contracts";
import { z } from "zod";

/** Envelope of the session reads, around the contract view. */
const SessionResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ session: SessionViewSchema }),
});

/** Time source; tests inject a fake one so no real waiting is needed. */
export interface Clock {
  now(): number;
}

/** Calls `fn` about once a second until the returned stop function is called. */
export type Ticker = (fn: () => void) => () => void;

export const systemClock: Clock = { now: () => Date.now() };

/** Remaining whole seconds: end minus now, rounded up, never negative. Never accumulates ticks. */
export function remainingSeconds(endsAtMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((endsAtMs - nowMs) / 1000));
}

const pad = (n: number) => String(n).padStart(2, "0");

export function formatRemaining(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Real ticker: the interval runs in a Web Worker so a background tab does not throttle it.
 * Falls back to a page timer where Workers are unavailable.
 */
export function workerTickerEvery(periodMs: number): Ticker {
  return (fn) => {
    if (
      typeof Worker !== "undefined" &&
      typeof Blob !== "undefined" &&
      typeof URL !== "undefined"
    ) {
      try {
        const url = URL.createObjectURL(
          new Blob([`setInterval(() => postMessage(0), ${periodMs});`], {
            type: "text/javascript",
          }),
        );
        const worker = new Worker(url);
        worker.onmessage = () => fn();
        return () => {
          worker.terminate();
          URL.revokeObjectURL(url);
        };
      } catch {
        // fall through to the page timer
      }
    }
    const id = setInterval(fn, periodMs);
    return () => clearInterval(id);
  };
}

/** About one tick a second, for the countdown. */
export const workerTicker: Ticker = workerTickerEvery(1000);

/** Notifies when the page becomes visible again. */
export interface VisibilitySource {
  subscribe(onVisible: () => void): () => void;
}

/** Real source: the document `visibilitychange` event, only when the tab turns visible. */
export const documentVisibility: VisibilitySource = {
  subscribe(onVisible) {
    if (typeof document === "undefined") return () => {};
    const handler = () => {
      if (document.visibilityState === "visible") onVisible();
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  },
};

export interface CountdownOptions {
  /** Stored end time (UTC ms) from the server. */
  endsAtMs: number;
  clock?: Clock;
  ticker?: Ticker;
  /** Server time minus client time, measured when the session was fetched. */
  serverOffsetMs?: number;
  /** When set, the display is refreshed at once whenever the tab becomes visible. */
  visibility?: VisibilitySource;
  /** Returns a fresh server offset (or null on failure); called when the tab becomes visible. */
  resync?: () => Promise<number | null>;
  onTick: (remainingSeconds: number) => void;
  /** Called once when the remaining time reaches zero. */
  onEnd?: () => void;
}

/** Computes the display from the end time on every tick, so a late or missed tick never drifts. */
export function createCountdown(opts: CountdownOptions): { stop: () => void } {
  const clock = opts.clock ?? systemClock;
  let offset = opts.serverOffsetMs ?? 0;
  let ended = false;
  let stopTicker: (() => void) | null = null;
  const refresh = () => {
    const left = remainingSeconds(opts.endsAtMs, clock.now() + offset);
    opts.onTick(left);
    if (left === 0 && !ended) {
      ended = true;
      stopTicker?.();
      opts.onEnd?.();
    }
  };
  refresh();
  // With no time left no ticker is started: a worker stopped while its script is still loading
  // leaves that request pending, and the page never becomes idle.
  if (!ended) stopTicker = (opts.ticker ?? workerTicker)(refresh);
  let stopped = false;
  const unsubscribe = opts.visibility?.subscribe(() => {
    refresh();
    const resync = opts.resync;
    if (!resync) return;
    void resync()
      .then((fresh) => {
        if (stopped || fresh === null) return;
        offset = fresh;
        refresh();
      })
      .catch(() => {});
  });
  return {
    stop: () => {
      stopped = true;
      unsubscribe?.();
      stopTicker?.();
    },
  };
}

/** The work clock of a session as read from the server; times are UTC ms on the server clock. */
export interface SessionClock {
  /** Server time of the read plus the remaining time; meaningless while paused. */
  endsAtMs: number;
  /** Server time minus device time, measured when the session was fetched. */
  serverOffsetMs: number;
  /** Seconds of work left at the read; the number stays there while paused. */
  remainingSeconds: number;
  /** The running user pause, which ends on its own at `endsAtMs`. */
  pause: { endsAtMs: number } | null;
}

/** Builds the clock of a session view fetched between the device times `beforeMs` and `afterMs`. */
export function sessionClock(
  view: z.infer<typeof SessionViewSchema>,
  beforeMs: number,
  afterMs: number,
): SessionClock {
  const serverNowMs = Date.parse(view.serverNow);
  return {
    endsAtMs: serverNowMs + view.remainingSeconds * 1000,
    serverOffsetMs: serverNowMs - (beforeMs + afterMs) / 2,
    remainingSeconds: view.remainingSeconds,
    pause: view.pause ? { endsAtMs: Date.parse(view.pause.endsAt) } : null,
  };
}

/** The server rounds the remaining time to whole seconds, so two reads can differ by this much. */
const END_ROUNDING_MS = 1000;
/** Wait before asking again after a failed read, or while a pause that should be over goes on. */
const REREAD_MS = 5000;
/** Wait before asking again when the countdown is at zero and the server still has time left. */
const END_REREAD_MS = 1000;

function sameClock(a: SessionClock, b: SessionClock): boolean {
  if (a.pause || b.pause) {
    return a.pause?.endsAtMs === b.pause?.endsAtMs && a.remainingSeconds === b.remainingSeconds;
  }
  if (a.remainingSeconds === 0 && b.remainingSeconds === 0) return true;
  return Math.abs(a.endsAtMs - b.endsAtMs) <= END_ROUNDING_MS;
}

/** Runs `fn` once after `ms`; returns the cancel function. */
export type Delay = (fn: () => void, ms: number) => () => void;

const timeoutDelay: Delay = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

export interface FollowOptions<S extends SessionClock> {
  session: S;
  /** Reads the session again; null on failure. */
  read: () => Promise<S | null>;
  /** Called when a later read shows another clock than the one followed. */
  onChange: (fresh: S) => void;
  onTick: (remainingSeconds: number) => void;
  clock?: Clock;
  ticker?: Ticker;
  visibility?: VisibilitySource;
  delay?: Delay;
  /** When set, a session with time left is also read every `pollMs`, for changes made elsewhere. */
  pollMs?: number;
}

/** Timers fire a few milliseconds early or late; without this a poll could slip by a whole tick. */
const POLL_SLACK_MS = 100;

/**
 * Shows the clock of a session. Running, it counts down to the end and reads the session again
 * there; paused, the number stands still and the session is read again when the pause ends on the
 * server clock. Both also read when the tab turns visible, and every `pollMs` when that is given.
 */
export function followSessionClock<S extends SessionClock>(
  opts: FollowOptions<S>,
): { stop: () => void } {
  const { session, onTick, visibility, pollMs } = opts;
  const clock = opts.clock ?? systemClock;
  let stopped = false;
  const delay = opts.delay ?? timeoutDelay;
  let cancel = () => {};
  let reading: Promise<S | null> | null = null;
  /** Reports a changed clock; otherwise returns the fresh read, if there is one. */
  const readOnce = async (): Promise<S | null> => {
    const fresh = await opts.read().catch(() => null);
    if (stopped || !fresh) return null;
    // Reaching zero is a change even within the rounding of the end: the work phase is over.
    const ranOut = session.remainingSeconds > 0 && fresh.remainingSeconds === 0 && !fresh.pause;
    if (!ranOut && sameClock(session, fresh)) return fresh;
    stopped = true;
    cancel();
    opts.onChange(fresh);
    return null;
  };
  /** One read at a time: whoever asks while one is in flight gets its answer. */
  const reread = (): Promise<S | null> => (reading ??= readOnce().finally(() => (reading = null)));

  const { pause } = session;
  if (!pause) {
    /** Asks until the server says the work time is over, or shows another clock. */
    const readAtEnd = () => {
      void reread().then((fresh) => {
        if (!stopped) cancel = delay(readAtEnd, fresh ? END_REREAD_MS : REREAD_MS);
      });
    };
    let readAtMs = clock.now();
    const poll = (left: number) => {
      // From zero on `readAtEnd` asks.
      if (pollMs === undefined || left === 0 || stopped || reading) return;
      if (clock.now() - readAtMs < pollMs - POLL_SLACK_MS) return;
      readAtMs = clock.now();
      void reread();
    };
    const countdown = createCountdown({
      endsAtMs: session.endsAtMs,
      serverOffsetMs: session.serverOffsetMs,
      clock,
      ticker: opts.ticker,
      visibility,
      resync: async () => (await reread())?.serverOffsetMs ?? null,
      onTick: (left) => {
        onTick(left);
        poll(left);
      },
      // A session followed from zero (the break itself) has no end left to wait for.
      onEnd: session.remainingSeconds > 0 ? readAtEnd : undefined,
    });
    return {
      stop: () => {
        stopped = true;
        cancel();
        countdown.stop();
      },
    };
  }

  onTick(session.remainingSeconds);
  const untilEndMs = () => pause.endsAtMs - (clock.now() + session.serverOffsetMs);
  /** Waits for the end of the pause, or for the next poll when that comes first. */
  const wait = (afterEndMs: number) => {
    const left = untilEndMs();
    const ms = left > 0 ? Math.min(left, pollMs ?? left) : afterEndMs;
    cancel = delay(() => {
      void reread().then(() => {
        if (!stopped) wait(REREAD_MS);
      });
    }, ms);
  };
  wait(0);
  const unsubscribe = visibility?.subscribe(() => void reread());
  return {
    stop: () => {
      stopped = true;
      cancel();
      unsubscribe?.();
    },
  };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ActiveSession extends SessionClock {
  id: string;
}

/** Loads the running session of a task (reload path). Null when none or on any failure. */
export async function loadActiveSession(
  taskId: string,
  clock: Clock = systemClock,
  doFetch: FetchLike = fetch,
): Promise<ActiveSession | null> {
  try {
    const before = clock.now();
    const res = await doFetch(`/api/sessions/active?taskId=${encodeURIComponent(taskId)}`, {
      cache: "no-store",
    });
    const view = await readSessionView(res);
    return view ? { id: view.id, ...sessionClock(view, before, clock.now()) } : null;
  } catch {
    return null;
  }
}

/** The session of a successful session read; null for a refusal or an off-contract answer. */
export async function readSessionView(res: Response) {
  const body: unknown = await res.json();
  const parsed = SessionResponseSchema.safeParse(body);
  return res.ok && parsed.success ? parsed.data.data.session : null;
}
