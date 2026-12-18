/**
 * Retry logic of the one-shot stream creation (`create-streams.ts`). Every attempt ends with its
 * connection closed: an open one reconnects forever, the process never exits, and `budget` and the other publishers,
 * which wait for the one-shot, never start.
 */
export interface SetupConnection {
  drain(): Promise<void>;
  close(): Promise<void>;
}

export async function createStreamsOnce<C extends SetupConnection>(opts: {
  connect: () => Promise<C>;
  ensure: (connection: C) => Promise<void>;
  attempts: number;
  retryDelayMs: number;
}): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    let connection: C | undefined;
    try {
      connection = await opts.connect();
      await opts.ensure(connection);
      await connection.drain();
      return;
    } catch (err) {
      await connection?.close();
      if (attempt >= opts.attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, opts.retryDelayMs));
    }
  }
}
