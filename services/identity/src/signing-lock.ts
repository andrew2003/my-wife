/**
 * Closes the window between `rules` reading the settings of the next cycle and storing its
 * contract (MW-545): a term written in it would be accepted and then dropped. After the read the
 * terms are refused for a short time; once the contract is stored the signed lock takes over.
 * In memory, like the per-user queue it is used from. Time is a parameter.
 */
export const SIGNING_LOCK_MS = 30_000;

export function createSigningLock(now: () => Date) {
  const held = new Map<string, { cycleId: string; until: number }>();
  return {
    hold(userId: string, cycleId: string): void {
      held.set(userId, { cycleId, until: now().getTime() + SIGNING_LOCK_MS });
    },
    holds(userId: string, cycleId: string): boolean {
      const lock = held.get(userId);
      return lock?.cycleId === cycleId && now().getTime() < lock.until;
    },
  };
}
