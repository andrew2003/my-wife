/**
 * Web activity for the late-night reminder (spec 22 section 3): a pointer press, key press or
 * wheel input while the page is visible. Page loads, focus changes, timers and scrolling do not
 * count, and nothing about the input itself is sent.
 */
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel"] as const;

/** Transport limit per tab, not a user setting. */
export const ACTIVITY_MIN_INTERVAL_MS = 60_000;

/** No body: the schedule service stamps the time. The response is not read. */
export function sendWebActivity(): Promise<unknown> {
  return fetch("/api/sleep/activity", { method: "POST" });
}

export function watchWebActivity({
  target,
  isVisible,
  now,
  send,
  minIntervalMs,
}: {
  target: EventTarget;
  isVisible: () => boolean;
  now: () => number;
  send: () => Promise<unknown>;
  minIntervalMs: number;
}): () => void {
  let lastSentAt: number | null = null;
  // Sends only on the input itself: an input inside the window is dropped, never queued.
  const onInput = (event: Event) => {
    if ((event as Partial<KeyboardEvent>).repeat || !isVisible()) return;
    const at = now();
    if (lastSentAt !== null && at - lastSentAt < minIntervalMs) return;
    lastSentAt = at;
    // A failed report is ignored and not retried; the next input after the window sends again.
    void (async () => send())().catch(() => undefined);
  };
  const options = { capture: true, passive: true };
  for (const type of ACTIVITY_EVENTS) target.addEventListener(type, onInput, options);
  return () => {
    for (const type of ACTIVITY_EVENTS) target.removeEventListener(type, onInput, options);
  };
}
