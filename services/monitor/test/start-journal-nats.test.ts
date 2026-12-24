import { afterAll, describe, expect, it } from "vitest";
import { connectNats, jetstreamName, subject } from "@my-wife/service-kit";
import { createStartJournal } from "../src/start-journal";

const url = process.env.NATS_URL;
const prefix = `t1593_${process.pid}_${Date.now()}`;

// Runs against the shared stack under its own subject prefix; skipped only without NATS_URL.
describe.skipIf(!url)("session start journal (NATS JetStream)", () => {
  let nats: Awaited<ReturnType<typeof connectNats>>;

  afterAll(async () => {
    const jsm = await nats.jetstreamManager();
    await jsm.streams.delete(jetstreamName("MONITOR_START_JOURNAL", prefix)).catch(() => undefined);
    await nats.drain();
  });

  it("keeps an entry for the next process until it is removed", async () => {
    nats = await connectNats(url!, "monitor-test");
    const first = await createStartJournal(nats, prefix);
    expect(await first.read()).toEqual([]);
    const entry = (sessionId: string) => ({ writer: "w1", userId: "u1", sessionId });
    const a = await first.append(entry("s1"));
    const b = await first.append(entry("s2"));
    const c = await first.append(entry("s3"));
    await first.remove(b);
    await first.remove(b);
    const next = await createStartJournal(nats, prefix);
    expect(await next.read()).toEqual([
      { id: a, entry: entry("s1") },
      { id: c, entry: entry("s3") },
    ]);
    await next.remove(a);
    await next.remove(c);
    expect(await next.read()).toEqual([]);
  });

  it("reports, removes and skips an entry it cannot read", async () => {
    const skipped: number[] = [];
    const journal = await createStartJournal(nats, prefix, (id) => skipped.push(id));
    const publish = async (text: string) =>
      (await nats.jetstream().publish(subject(prefix, "journal.monitor.start"), text)).seq;
    const good = { writer: "w1", userId: "u1", sessionId: "s1" };
    const bad = [
      "{not json",
      "null",
      "[]",
      JSON.stringify({ writer: "w1", sessionId: "s1" }),
      JSON.stringify({ ...good, startedAt: "yesterday" }),
      JSON.stringify({ ...good, heartbeats: "yes" }),
    ];
    const badIds: number[] = [];
    for (const text of bad) badIds.push(await publish(text));
    const last = { ...good, startedAt: "2026-12-23T02:00:00.000Z", heartbeats: true };
    const id = await journal.append(last);
    expect(await journal.read()).toEqual([{ id, entry: last }]);
    expect(skipped).toEqual(badIds);
    // Removed, so a later process does not meet them again.
    skipped.length = 0;
    expect(await journal.read()).toEqual([{ id, entry: last }]);
    expect(skipped).toEqual([]);
    await journal.remove(id);
  });
});
