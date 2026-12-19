import { describe, expect, it } from "vitest";
import { createSigningLock, SIGNING_LOCK_MS } from "../src/signing-lock";

const START = new Date("2026-03-05T10:00:00Z");

describe("the lock of next-cycle terms during a signature", () => {
  it.each([
    ["just after the read", "c1", 0, true],
    ["just before it expires", "c1", SIGNING_LOCK_MS - 1, true],
    ["once it expired", "c1", SIGNING_LOCK_MS, false],
    ["for another cycle", "c2", 0, false],
  ])("%s", (_name, cycleId, afterMs, held) => {
    const clock = { at: START };
    const lock = createSigningLock(() => clock.at);
    lock.hold("u1", "c1");
    clock.at = new Date(START.getTime() + afterMs);
    expect(lock.holds("u1", cycleId)).toBe(held);
    expect(lock.holds("u2", cycleId)).toBe(false);
  });
});
