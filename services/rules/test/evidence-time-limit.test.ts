import type { EventEnvelope } from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type RulesDeps } from "../src/app";
import {
  EVIDENCE_MAX_FILES,
  EVIDENCE_READ_BUDGET_MS,
  InMemoryEvidenceStore,
  type EvidenceReader,
  type ExtractedEvidence,
} from "../src/evidence";
import { createDrizzleStores } from "../src/drizzle-stores";
import { createAiEvidenceReader } from "../src/evidence-reader";
import { InMemoryFaultStore } from "../src/fault";
import { createProductionDeps } from "../src/production";

const USER = "11111111-1111-4111-8111-111111111111";
const T0 = new Date("2026-11-26T03:00:00.000Z");
/** The web proxy drops a request that has no answer after this long (Next `proxyTimeout`). */
const WEB_PROXY_TIMEOUT_MS = 30_000;

const FACTS: ExtractedEvidence = {
  kind: "call_log",
  startAt: T0.toISOString(),
  endAt: null,
  timeText: "03:00",
  timeSource: "content",
  text: "log 03:00",
  contentMatches: true,
};

const png = (tag: string) => ({
  name: `${tag}.png`,
  mimeType: "image/png",
  dataBase64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]).toString(
    "base64",
  ),
});

const names = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A reader that takes `ms(name)` per file and records what it was asked to do. */
function slowReader(ms: (name: string) => number, facts: (name: string) => unknown = () => FACTS) {
  const seen = { started: [] as string[], inFlight: 0, most: 0, signals: [] as AbortSignal[] };
  const read: EvidenceReader = async (file, context) => {
    seen.started.push(file.name);
    if (context.signal) seen.signals.push(context.signal);
    seen.most = Math.max(seen.most, ++seen.inFlight);
    await wait(ms(file.name));
    seen.inFlight--;
    return facts(file.name) as ExtractedEvidence | null;
  };
  return { read, seen };
}

async function build(deps: Partial<RulesDeps>) {
  const faultStore = new InMemoryFaultStore();
  const evidenceStore = new InMemoryEvidenceStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    faultStore,
    evidenceStore,
    now: () => T0,
    evidenceSealKey: Buffer.alloc(32, 1),
    ...deps,
  });
  await app.inject({
    method: "POST",
    url: "/events/fault-detected",
    payload: {
      id: "44444444-4444-4444-8444-444444444444",
      type: "fault.detected",
      userId: USER,
      occurredAt: T0.toISOString(),
      schemaVersion: 1,
      payload: {
        signalRef: "s1",
        type: "no_face",
        occurredAt: T0.toISOString(),
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      },
    } as EventEnvelope,
  });
  const id = faultStore.list(USER)[0]!.id;
  /** Sends the answer and advances the fake clock until it is answered. */
  async function upload(files: ReturnType<typeof png>[]) {
    let answeredAfter: number | undefined;
    let elapsed = 0;
    const pending = app
      .inject({
        method: "POST",
        url: `/faults/${id}/answer`,
        headers: { "x-user-id": USER },
        payload: { reasonText: "I was on a call", evidenceKind: "call_log", files },
      })
      .then((res) => {
        answeredAfter = elapsed;
        return res;
      });
    while (answeredAfter === undefined && elapsed < 10 * WEB_PROXY_TIMEOUT_MS) {
      await vi.advanceTimersByTimeAsync(500);
      elapsed += 500;
    }
    const res = await pending;
    return { res, answeredAfter: answeredAfter! };
  }
  const status = () => faultStore.list(USER)[0]!.status;
  const stored = () => evidenceStore.all().length;
  return { upload, status, stored };
}

describe("an answer with several slow files", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("keeps the default time for reading inside the web proxy limit", () => {
    expect(EVIDENCE_READ_BUDGET_MS).toBeLessThan(WEB_PROXY_TIMEOUT_MS);
  });

  it("reads them together and answers before the proxy gives up", async () => {
    const { read } = slowReader(() => 20_000);
    const t = await build({ readEvidence: read });
    const { res, answeredAfter } = await t.upload([png("a"), png("b"), png("c")]);
    expect(answeredAfter).toBeLessThan(WEB_PROXY_TIMEOUT_MS);
    expect(res.statusCode).toBe(200);
    expect(t.status()).toBe("under_review");
    expect(t.stored()).toBe(3);
  });

  it.each([
    { name: "one file never comes back", slow: ["b"], files: ["a", "b", "c"] },
    { name: "every file is too slow", slow: ["a", "b"], files: ["a", "b"] },
  ])("says to retry and stores nothing when $name", async ({ slow, files }) => {
    const { read, seen } = slowReader((n) => (slow.includes(n.slice(0, 1)) ? 90_000 : 1_000));
    const t = await build({ readEvidence: read });
    const { res, answeredAfter } = await t.upload(files.map(png));
    expect(answeredAfter).toBeLessThan(WEB_PROXY_TIMEOUT_MS);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("rules.evidence_read_timeout");
    expect(seen.signals.every((s) => s.aborted)).toBe(true);
    // A read that finishes late changes nothing.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.status()).toBe("pending_reason");
    expect(t.stored()).toBe(0);
  });

  it("keeps the code of a file that cannot be read for a read that did finish", async () => {
    const { read } = slowReader(
      () => 1_000,
      () => null,
    );
    const t = await build({ readEvidence: read });
    const { res } = await t.upload([png("a")]);
    expect(res.json().error.code).toBe("rules.evidence_no_datetime");
  });

  it("reads every allowed file at once, so none waits for another", async () => {
    const { read, seen } = slowReader(() => 25_000);
    const t = await build({ readEvidence: read });
    const { res, answeredAfter } = await t.upload(names(EVIDENCE_MAX_FILES).map(png));
    expect(answeredAfter).toBeLessThan(WEB_PROXY_TIMEOUT_MS);
    expect(res.statusCode).toBe(200);
    expect(seen.most).toBe(EVIDENCE_MAX_FILES);
    expect(t.stored()).toBe(EVIDENCE_MAX_FILES);
  });

  it("refuses more slow files than are read at once, then takes them in two answers", async () => {
    const { read, seen } = slowReader(() => 15_000);
    const t = await build({ readEvidence: read });
    const all = names(2 * EVIDENCE_MAX_FILES).map(png);
    const refused = await t.upload(all);
    expect(refused.res.statusCode).toBe(422);
    expect(refused.res.json().error.code).toBe("rules.evidence_too_many_files");
    expect(seen.started).toEqual([]);
    expect(t.stored()).toBe(0);
    for (const part of [all.slice(0, EVIDENCE_MAX_FILES), all.slice(EVIDENCE_MAX_FILES)]) {
      expect((await t.upload(part)).res.statusCode).toBe(200);
    }
    expect(t.stored()).toBe(all.length);
  });

  it.each([
    { max: 1, files: 1, status: 200 },
    { max: 1, files: 2, status: 422 },
    { max: 8, files: 8, status: 200 },
  ])("follows a configured limit of $max for $files files", async ({ max, files, status }) => {
    const t = await build({
      readEvidence: slowReader(() => 15_000).read,
      evidenceMaxFiles: max,
    });
    const { res } = await t.upload(names(files).map(png));
    expect(res.statusCode).toBe(status);
    expect(t.stored()).toBe(status === 200 ? files : 0);
  });

  it("counts the time spent on the settings against the same limit", async () => {
    const { read } = slowReader(() => 20_000);
    const t = await build({
      readEvidence: read,
      readEvidenceSettings: async () => {
        await wait(10_000);
        return { maxFileMb: 10, retentionDays: 30 };
      },
    });
    const { res, answeredAfter } = await t.upload([png("a")]);
    expect(answeredAfter).toBeLessThan(WEB_PROXY_TIMEOUT_MS);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("rules.evidence_read_timeout");
    expect(t.stored()).toBe(0);
  });

  it.each([
    { budget: 5_000, readMs: 4_000, status: 200, stored: 1 },
    { budget: 5_000, readMs: 6_000, status: 422, stored: 0 },
    { budget: 29_000, readMs: 28_500, status: 200, stored: 1 },
  ])(
    "follows a configured time limit of $budget ms for a $readMs ms read",
    async ({ budget, readMs, status, stored }) => {
      const t = await build({
        readEvidence: slowReader(() => readMs).read,
        evidenceReadBudgetMs: budget,
      });
      const { res } = await t.upload([png("a")]);
      expect(res.statusCode).toBe(status);
      expect(t.stored()).toBe(stored);
    },
  );

  it("sends nothing to be read when one file has a refused format", async () => {
    const { read, seen } = slowReader(() => 1_000);
    const t = await build({ readEvidence: read });
    const { res } = await t.upload([
      png("a"),
      { name: "b.txt", mimeType: "text/plain", dataBase64: "aGk=" },
    ]);
    expect(res.json().error.code).toBe("rules.evidence_bad_format");
    expect(seen.started).toEqual([]);
  });
});

describe("createAiEvidenceReader", () => {
  it("drops the request to ai when the time for the answer is over", async () => {
    const reader = createAiEvidenceReader({
      aiUrl: () => "http://ai",
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        }),
    });
    const stop = new AbortController();
    const read = reader(
      { name: "a.png", mimeType: "image/png", bytes: Buffer.from("x") },
      { userId: USER, faultId: "f1", faultType: "no_face", signal: stop.signal },
    );
    stop.abort();
    await expect(read).resolves.toBeNull();
  });
});

describe("the time limit of the deployed service", () => {
  const deps = (env: NodeJS.ProcessEnv) =>
    createProductionDeps({
      config: loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
      env,
      nats: { isClosed: () => false, publish: () => {} } as never,
      stores: createDrizzleStores({} as never),
    });

  it("takes the limits from the environment, or leaves the defaults", () => {
    expect(deps({ EVIDENCE_READ_BUDGET_MS: "29999", EVIDENCE_MAX_FILES: "2" })).toMatchObject({
      evidenceReadBudgetMs: 29_999,
      evidenceMaxFiles: 2,
    });
    expect(deps({ EVIDENCE_READ_BUDGET_MS: "" }).evidenceReadBudgetMs).toBeUndefined();
    expect(deps({}).evidenceMaxFiles).toBeUndefined();
  });

  it.each(["0", "-1", "1.5", "soon"])("does not start with a limit of %s", (value) => {
    expect(() => deps({ EVIDENCE_READ_BUDGET_MS: value })).toThrow("EVIDENCE_READ_BUDGET_MS");
    expect(() => deps({ EVIDENCE_MAX_FILES: value })).toThrow("EVIDENCE_MAX_FILES");
  });

  it.each(["30000", "45000"])(
    "does not start with %s ms, when the web proxy would give up first",
    (value) => {
      expect(() => deps({ EVIDENCE_READ_BUDGET_MS: value })).toThrow("EVIDENCE_READ_BUDGET_MS");
    },
  );
});
