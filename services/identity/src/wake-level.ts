import { ListRoutinesResponseSchema, type RoutineLevel } from "@my-wife/contracts";

/** The level of the wake-up routine in force; undefined without one. Rejects when unknown. */
export type WakeUpLevel = (userId: string) => Promise<RoutineLevel | undefined>;

/** Transport limit of the internal read, so a revoke never hangs on a stuck service. */
const TIMEOUT_MS = 3_000;

export function createWakeLevelReader(options: {
  /** Read per request, so the dev runner can pass the URL of a service that starts later. */
  scheduleUrl: () => string;
  fetch?: typeof fetch;
}): WakeUpLevel {
  return async (userId) => {
    const res = await (options.fetch ?? fetch)(`${options.scheduleUrl()}/routines`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`wake-up level unknown (${res.status})`);
    const body = ListRoutinesResponseSchema.parse(await res.json());
    if (!body.ok) throw new Error("wake-up level unknown");
    // `level` is the one in force: a pending lowering from commit still reads `commit`.
    return body.data.routines.find((r) => r.id === "wake")?.level;
  };
}
