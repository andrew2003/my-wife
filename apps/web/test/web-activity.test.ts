import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_MIN_INTERVAL_MS, sendWebActivity, watchWebActivity } from "../lib/web-activity";

type Step =
  { type: string; repeat?: boolean; atMs?: number } | { advanceToMs: number } | { stop: true };

function run(steps: Step[], { visible = true, send = () => Promise.resolve() } = {}) {
  const target = new EventTarget();
  const sent = vi.fn(send);
  let clock = 0;
  const stop = watchWebActivity({
    target,
    isVisible: () => visible,
    now: () => clock,
    send: sent,
    minIntervalMs: ACTIVITY_MIN_INTERVAL_MS,
  });
  for (const step of steps) {
    if ("stop" in step) stop();
    else if ("advanceToMs" in step) clock = step.advanceToMs;
    else {
      clock = step.atMs ?? clock;
      const event = new Event(step.type);
      if (step.repeat !== undefined) Object.defineProperty(event, "repeat", { value: step.repeat });
      target.dispatchEvent(event);
    }
  }
  return sent;
}

describe("watchWebActivity", () => {
  it.each<{ name: string; steps: Step[]; visible?: boolean; sends: number }>([
    { name: "a pointer press", steps: [{ type: "pointerdown" }], sends: 1 },
    { name: "a key press", steps: [{ type: "keydown", repeat: false }], sends: 1 },
    { name: "a wheel input", steps: [{ type: "wheel" }], sends: 1 },
    {
      name: "a pointer press while hidden",
      steps: [{ type: "pointerdown" }],
      visible: false,
      sends: 0,
    },
    { name: "a key press while hidden", steps: [{ type: "keydown" }], visible: false, sends: 0 },
    { name: "a wheel input while hidden", steps: [{ type: "wheel" }], visible: false, sends: 0 },
    { name: "a pointer move", steps: [{ type: "pointermove" }], sends: 0 },
    { name: "a scroll", steps: [{ type: "scroll" }], sends: 0 },
    { name: "a visibility change", steps: [{ type: "visibilitychange" }], sends: 0 },
    { name: "a focus", steps: [{ type: "focus" }], sends: 0 },
    { name: "an auto-repeated key", steps: [{ type: "keydown", repeat: true }], sends: 0 },
    { name: "no input while time passes", steps: [{ advanceToMs: 600_000 }], sends: 0 },
    {
      name: "a second input after 59 s",
      steps: [{ type: "pointerdown" }, { type: "wheel", atMs: 59_000 }],
      sends: 1,
    },
    {
      name: "a second input after 60 s",
      steps: [{ type: "pointerdown" }, { type: "wheel", atMs: 60_000 }],
      sends: 2,
    },
    {
      name: "a dropped input, with nothing sent later on its behalf",
      steps: [{ type: "pointerdown" }, { type: "wheel", atMs: 30_000 }, { advanceToMs: 600_000 }],
      sends: 1,
    },
    {
      name: "input after stop",
      steps: [{ type: "pointerdown" }, { stop: true }, { type: "pointerdown", atMs: 120_000 }],
      sends: 1,
    },
  ])("$name: $sends send(s)", ({ steps, visible, sends }) => {
    expect(run(steps, { visible })).toHaveBeenCalledTimes(sends);
  });

  it.each([
    { name: "rejects", send: () => Promise.reject(new Error("offline")) },
    {
      name: "throws",
      send: (): Promise<void> => {
        throw new Error("offline");
      },
    },
  ])("ignores a send that $name and sends again in the next window", async ({ send }) => {
    const sent = run([{ type: "pointerdown" }, { type: "pointerdown", atMs: 60_000 }], { send });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveBeenCalledTimes(2);
  });
});

describe("sendWebActivity", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts to the activity route with no body and no content type", async () => {
    const fetchFn = vi.fn(async () => new Response(null));
    vi.stubGlobal("fetch", fetchFn);
    await sendWebActivity();
    expect(fetchFn.mock.calls).toEqual([["/api/sleep/activity", { method: "POST" }]]);
  });
});
