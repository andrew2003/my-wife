/** How `rules` receives an evidence upload: file by file, one large body at a time (#1822). */
import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { createApp, type RulesDeps } from "../src/app";
import { InMemoryEvidenceStore, openBytes, type ExtractedEvidence } from "../src/evidence";
import { createAiEvidenceReader } from "../src/evidence-reader";
import { InMemoryFaultStore } from "../src/fault";

const MIB = 1024 * 1024;
const REASON = "55555555-5555-4555-8555-555555555555";
const T0 = new Date("2026-11-26T03:00:00.000Z");
const KEY = Buffer.alloc(32, 1);
const user = (i: number) => `11111111-1111-4111-8111-11111111111${i}`;

const FACTS: ExtractedEvidence = {
  kind: "call_log",
  startAt: T0.toISOString(),
  endAt: null,
  timeText: "03:00",
  timeSource: "content",
  text: "log 03:00",
  contentMatches: true,
};

/** A PNG of `bytes` bytes with varied content, so a lost or shifted byte shows. */
function png(bytes: number): Buffer {
  const file = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) file[i] = (i * 31 + (i >> 8)) & 0xff;
  file.set([0x89, 0x50, 0x4e, 0x47]);
  return file;
}

async function build(deps: Partial<RulesDeps> = {}, users = 1) {
  const faultStore = new InMemoryFaultStore();
  const evidenceStore = new InMemoryEvidenceStore();
  const app = createApp(loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }), {
    faultStore,
    evidenceStore,
    now: () => T0,
    evidenceSealKey: KEY,
    readEvidence: async () => FACTS,
    ...deps,
  });
  const faults: string[] = [];
  for (let i = 0; i < users; i++) {
    const env = {
      id: `44444444-4444-4444-8444-44444444444${i}`,
      type: "fault.detected",
      userId: user(i),
      occurredAt: T0.toISOString(),
      schemaVersion: 1,
      payload: {
        signalRef: `s${i}`,
        type: "no_face",
        occurredAt: T0.toISOString(),
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      },
    } as EventEnvelope;
    await app.inject({ method: "POST", url: "/events/fault-detected", payload: env });
    faults.push(faultStore.list(user(i))[0]!.id);
  }
  const post = (i: number, payload: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: `/faults/${faults[i]}/answer`,
      headers: { "x-user-id": user(i), "content-type": "application/json", ...headers },
      payload,
    });
  const stored = (i: number) =>
    evidenceStore
      .listByFault(user(i), faults[i]!)
      .map((r) => openBytes(KEY, r.sealed, `${r.userId}:${r.id}`));
  return { app, post, stored };
}

const answer = (dataBase64: string[]) =>
  JSON.stringify({
    reasonRef: REASON,
    files: dataBase64.map((d, i) => ({ name: `${i}.png`, mimeType: "image/png", dataBase64: d })),
  });

describe("evidence upload body", () => {
  it("stores every file byte for byte, in order", async () => {
    const files = [png(3 * MIB + 1), png(5), png(MIB + 2)];
    const { post, stored } = await build();
    const res = await post(0, answer(files.map((f) => f.toString("base64"))));
    expect(res.statusCode).toBe(200);
    expect(stored(0).map((f, i) => f.equals(files[i]!))).toEqual([true, true, true]);
  });

  it("reads base64 written with JSON escapes and an escaped key", async () => {
    const file = Buffer.concat([png(4), Buffer.alloc(3000, 0xff)]);
    const escaped = file.toString("base64").replaceAll("/", "\\/").replace("i", "\\u0069");
    const { post, stored } = await build();
    const res = await post(
      0,
      `{"reasonRef":"${REASON}","files":[{"name":"a\\"dataBase64\\":.png","mimeType":"image/png",` +
        `"data\\u0042ase64" : "${escaped}\\n"}]}`,
    );
    expect(res.statusCode).toBe(200);
    expect(stored(0)[0]!.equals(file)).toBe(true);
  });

  it.each([
    ["a truncated body", `{"reasonRef":null,"files":[{"dataBase64":"iVBO`],
    ["a raw line break in a file", `{"reasonRef":null,"files":[{"dataBase64":"iV\nBO"}]}`],
    ["an unknown escape in a file", `{"reasonRef":null,"files":[{"dataBase64":"iV\\qBO"}]}`],
    ["no JSON", `files`],
    ["an empty file", answer([""])],
  ])("answers 400 to %s", async (_name, payload) => {
    const { post } = await build();
    expect((await post(0, payload)).statusCode).toBe(400);
  });

  it("refuses a body over the limit, with and without a declared size", async () => {
    const { post, app } = await build({ evidenceBodyLimitBytes: 1000 });
    const big = answer([png(2000).toString("base64")]);
    expect((await post(0, big)).statusCode).toBe(413);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as { port: number };
    const chunked = await fetch(`http://127.0.0.1:${port}/faults/x/answer`, {
      method: "POST",
      headers: { "x-user-id": user(0), "content-type": "application/json" },
      body: new Blob([big]).stream(),
      duplex: "half",
    } as RequestInit);
    expect(chunked.status).toBe(413);
    await app.close();
  });

  it("refuses text outside the files that would have to be held whole", async () => {
    const { post } = await build();
    const res = await post(0, JSON.stringify({ reasonRef: "x".repeat(MIB), files: [] }));
    expect(res.statusCode).toBe(413);
  });
});

describe("large evidence answers at once", () => {
  const big = answer([png(2 * MIB).toString("base64")]);
  const small = answer([png(100).toString("base64")]);

  /** A reader that holds every read until `open`, and records whose files arrived. */
  function held() {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const reads: string[] = [];
    const readEvidence: RulesDeps["readEvidence"] = async (_file, context) => {
      reads.push(context.userId);
      await gate;
      return FACTS;
    };
    return { open, reads, readEvidence };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  it("takes one at a time and stores each; small ones do not wait", async () => {
    const { open, reads, readEvidence } = held();
    const { post } = await build({ readEvidence }, 3);
    const first = post(0, big).then((r) => r.statusCode);
    await settle();
    const second = post(1, big).then((r) => r.statusCode);
    const third = post(2, small).then((r) => r.statusCode);
    await settle();
    expect(reads).toEqual([user(0), user(2)]);
    open();
    expect(await Promise.all([first, second, third])).toEqual([200, 200, 200]);
    expect(reads).toEqual([user(0), user(2), user(1)]);
  });

  it("asks to try again when no room comes in time, and stores nothing", async () => {
    const { open, readEvidence } = held();
    const { post, stored } = await build({ readEvidence, evidenceUploadWaitMs: 100 }, 2);
    const first = post(0, big).then((r) => r.statusCode);
    await settle();
    const second = await post(1, big);
    expect(second.statusCode).toBe(503);
    expect(second.json()).toEqual({ ok: false, error: { code: "rules.evidence_read_timeout" } });
    expect(stored(1)).toEqual([]);
    open();
    expect(await first).toBe(200);
    // The room is free again, also after refusals of the body itself.
    expect((await post(1, "x".repeat(2 * MIB))).statusCode).toBeGreaterThanOrEqual(400);
    expect((await post(1, big)).statusCode).toBe(200);
  });

  it("does not let a sender without a user take the room", async () => {
    const { post } = await build();
    expect((await post(0, big, { "x-user-id": "" })).statusCode).toBe(401);
  });

  it("counts the wait in the time for reading the files", async () => {
    const reads: string[] = [];
    const readEvidence: RulesDeps["readEvidence"] = async (_file, context) => {
      reads.push(context.userId);
      await new Promise((resolve) => setTimeout(resolve, 400));
      return FACTS;
    };
    const { post } = await build({ readEvidence, evidenceReadBudgetMs: 600 }, 2);
    const first = post(0, big);
    await settle();
    const second = await post(1, big);
    expect((await first).statusCode).toBe(200);
    // About 200 ms were spent waiting, so its own 400 ms read no longer fits in 600 ms.
    expect(second.json().error.code).toBe("rules.evidence_read_timeout");
  });
});

describe("the file sent to ai", () => {
  it("is streamed for a large file, with its length, as the same JSON", async () => {
    const file = png(3 * MIB + 1);
    let sent: RequestInit | undefined;
    let raw = "";
    const read = createAiEvidenceReader({
      aiUrl: () => "http://ai",
      fetchFn: async (_url, init) => {
        sent = init;
        raw = await new Response(init!.body).text();
        return Response.json({ ok: true, data: { facts: null } });
      },
    });
    await read(
      { name: "a.png", mimeType: "image/png", bytes: file },
      { userId: "u1", faultId: "f1", faultType: "no_face" },
    );
    expect(sent!.body).toBeInstanceOf(ReadableStream);
    expect((sent!.headers as Record<string, string>)["content-length"]).toBe(
      String(Buffer.byteLength(raw)),
    );
    expect(JSON.parse(raw)).toEqual({
      faultId: "f1",
      faultType: "no_face",
      mimeType: "image/png",
      fileBase64: file.toString("base64"),
    });
  });
});
