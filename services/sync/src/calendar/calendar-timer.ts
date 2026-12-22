import type { CalendarCoordinator } from "./calendar-coordinator";

export type CalendarTimerDeps = {
  coordinator: CalendarCoordinator;
  /** Users with a calendar link; the coordinator applies each user's own interval. */
  users(): Promise<string[]>;
  /** How often the timer checks who is due (the per-user interval is the setting). */
  tickMs: number;
  now(): Date;
  /** Injectable for tests. */
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  onError?: (message: string) => void;
};

/** Starts the automatic calendar sync; returns a function that stops it. */
export function startCalendarTimer(deps: CalendarTimerDeps): () => void {
  const set = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout));
  let running = false;
  const handle = set(() => {
    if (running) return;
    running = true;
    void deps
      .users()
      .then(async (ids) => {
        await deps.coordinator.runDue(ids, deps.now());
        await deps.coordinator.runChanged(ids, deps.now());
      })
      .catch((e) => deps.onError?.(e instanceof Error ? e.message : "calendar timer failed"))
      .finally(() => {
        running = false;
      });
  }, deps.tickMs);
  return () => clear(handle);
}
