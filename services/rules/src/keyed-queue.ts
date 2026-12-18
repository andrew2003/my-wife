export type Awaitable<T> = T | Promise<T>;

/**
 * Runs the work of one key one at a time, so a read followed by a write is not interleaved with
 * another of the same key. Enough for the single deployed `rules` container.
 */
export function createKeyedQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(work, work);
    tails.set(key, run);
    return run;
  };
}
