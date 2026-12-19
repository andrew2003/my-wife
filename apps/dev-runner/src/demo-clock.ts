/**
 * The simulated time of the demo. `DEMO_NOW` pins it, so the sample week reads as on the canvas.
 * `DEMO_CLOCK_START` starts it at that instant and lets it run, for a server that must neither
 * depend on the hour it was started nor stand still (the end-to-end suite). Without either, the
 * real clock is used.
 */
export interface DemoClock {
  mode: "real" | "pinned" | "shifted";
  now(): Date;
}

function instant(env: Record<string, string | undefined>, key: string): Date | undefined {
  const value = env[key];
  if (!value) return undefined;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new Error(`${key} must be an ISO 8601 date-time`);
  return at;
}

export function demoClockFromEnv(
  env: Record<string, string | undefined>,
  realNow: () => Date = () => new Date(),
): DemoClock {
  const pinned = instant(env, "DEMO_NOW");
  const start = instant(env, "DEMO_CLOCK_START");
  if (pinned && start) throw new Error("DEMO_NOW and DEMO_CLOCK_START cannot both be set");
  if (pinned) return { mode: "pinned", now: () => new Date(pinned) };
  if (!start) return { mode: "real", now: realNow };
  const offsetMs = start.getTime() - realNow().getTime();
  return { mode: "shifted", now: () => new Date(realNow().getTime() + offsetMs) };
}
