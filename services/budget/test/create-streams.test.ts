import { describe, expect, it, vi } from "vitest";
import { createStreamsOnce } from "../src/stream-setup";

function connection(drain: () => Promise<void> = async () => undefined) {
  return { drain: vi.fn(drain), close: vi.fn(async () => undefined) };
}

const failing = (times: number) => {
  let left = times;
  return vi.fn(async () => {
    if (left-- > 0) throw new Error("JetStream not ready");
  });
};

// A connection left open reconnects forever, so the one-shot never exits and ingest never starts.
describe("createStreamsOnce (MW-400)", () => {
  it.each([
    // name, failing ensure calls, connections, closed, drained
    ["drains the connection after success", 0, 1, 0, 1],
    ["closes every failed connection before the next attempt", 2, 3, 2, 1],
  ])("%s", async (_name, failures, connections, closed, drained) => {
    const opened: ReturnType<typeof connection>[] = [];
    await createStreamsOnce({
      connect: async () => {
        expect(opened.every((c) => c.close.mock.calls.length === 1)).toBe(true);
        const next = connection();
        opened.push(next);
        return next;
      },
      ensure: failing(failures),
      attempts: 5,
      retryDelayMs: 0,
    });
    expect(opened).toHaveLength(connections);
    expect(opened.filter((c) => c.close.mock.calls.length > 0)).toHaveLength(closed);
    expect(opened.filter((c) => c.drain.mock.calls.length > 0)).toHaveLength(drained);
  });

  it("gives up with the error and no open connection", async () => {
    const opened: ReturnType<typeof connection>[] = [];
    await expect(
      createStreamsOnce({
        connect: async () => {
          const next = connection();
          opened.push(next);
          return next;
        },
        ensure: failing(10),
        attempts: 3,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow("JetStream not ready");
    expect(opened.map((c) => c.close.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("closes the connection when draining fails", async () => {
    const broken = connection(async () => {
      throw new Error("drain failed");
    });
    const connect = vi.fn().mockResolvedValueOnce(broken).mockResolvedValue(connection());
    await createStreamsOnce({ connect, ensure: failing(0), attempts: 3, retryDelayMs: 0 });
    expect(broken.close).toHaveBeenCalledTimes(1);
  });

  it("retries while NATS does not accept connections yet", async () => {
    const ready = connection();
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValue(ready);
    await createStreamsOnce({ connect, ensure: failing(0), attempts: 3, retryDelayMs: 0 });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(ready.drain).toHaveBeenCalledTimes(1);
  });
});
