/**
 * One receipt at a time per (user, bank reference): the check for an earlier receipt with that
 * reference and the save of this one must not interleave. `ingest` runs as a single process.
 */
const queues = new Map<string, Promise<unknown>>();

export async function withRefLock<T>(
  userId: string,
  bankTransactionRef: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${userId}\u0000${bankTransactionRef}`;
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
  queues.set(key, run);
  try {
    return await run;
  } finally {
    if (queues.get(key) === run) queues.delete(key);
  }
}
