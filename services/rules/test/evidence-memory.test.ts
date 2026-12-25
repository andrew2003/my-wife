/**
 * The largest answers the body limit admits, on a `rules` process with the heap of the container
 * (192 MB), must fit under its 256 MB memory limit (#1822). The process is measured by how much it
 * grows: what it holds when idle depends on the machine and Node, the growth much less. The idle
 * container uses under 100 MB of the limit, which leaves more than the 128 MB allowed here.
 */
import { fork } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MIB = 1024 * 1024;
const T0 = "2026-11-26T03:00:00.000Z";

/** `ai` as far as this test needs it: takes the file and proposes facts. */
async function startAi() {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      const facts = {
        kind: "call_log",
        startAt: T0,
        endAt: null,
        timeText: "03:00",
        timeSource: "content",
        text: "log 03:00",
        contentMatches: true,
      };
      res.end(JSON.stringify({ ok: true, data: { facts } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function startRules(aiUrl: string) {
  const child = fork(fileURLToPath(new URL("./evidence-memory-server.ts", import.meta.url)), [], {
    execArgv: ["--expose-gc", "--max-old-space-size=192", "--import", "tsx"],
    env: { ...process.env, AI_URL: aiUrl, NODE_OPTIONS: "" },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr!.on("data", (d) => (errors += String(d)));
  const port = await new Promise<number>((resolve, reject) => {
    child.once("message", (m) => resolve((m as { port: number }).port));
    child.once("exit", (code) => reject(new Error(`rules exited ${code}: ${errors}`)));
  });
  return { child, base: `http://127.0.0.1:${port}` };
}

async function memoryOf(base: string) {
  return (await (await fetch(`${base}/memory`)).json()) as { maxRssBytes: number; stored: number };
}

const userId = (i: number) => `11111111-1111-4111-8111-11111111111${i}`;

async function openFault(base: string, user: string): Promise<string> {
  await fetch(`${base}/events/fault-detected`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: user.replace(/^1/, "4"),
      type: "fault.detected",
      userId: user,
      occurredAt: T0,
      schemaVersion: 1,
      payload: {
        signalRef: user,
        type: "no_face",
        occurredAt: T0,
        reason: "none",
        reasonRef: null,
        reasonKind: null,
        overlapsOutage: false,
      },
    }),
  });
  const list = await fetch(`${base}/faults`, { headers: { "x-user-id": user } });
  return ((await list.json()) as { data: { faults: { id: string }[] } }).data.faults[0]!.id;
}

describe("memory of the largest evidence answers", () => {
  it.each([
    ["one answer", 1],
    ["three answers at once", 3],
  ])(
    "stores %s of 4 files filling the body limit under 256 MB",
    async (_name, answers) => {
      const ai = await startAi();
      const rules = await startRules(ai.url);
      try {
        const file = Buffer.alloc(9 * MIB - 1024, 7);
        file.set([0x89, 0x50, 0x4e, 0x47]);
        const dataBase64 = file.toString("base64");
        const body = JSON.stringify({
          reasonText: "x".repeat(2000),
          evidenceKind: "call_log",
          files: Array.from({ length: 4 }, () => ({
            name: "a.png",
            mimeType: "image/png",
            dataBase64,
          })),
        });
        const users = Array.from({ length: answers }, (_, i) => userId(i));
        const faults = await Promise.all(users.map((u) => openFault(rules.base, u)));
        const idle = await memoryOf(rules.base);
        const statuses = await Promise.all(
          faults.map(async (id, i) => {
            const res = await fetch(`${rules.base}/faults/${id}/answer`, {
              method: "POST",
              headers: { "x-user-id": users[i]!, "content-type": "application/json" },
              body,
            });
            return res.status;
          }),
        );
        expect(statuses).toEqual(users.map(() => 200));
        const memory = await memoryOf(rules.base);
        expect(memory.stored).toBe(4 * answers);
        const grown = Math.round((memory.maxRssBytes - idle.maxRssBytes) / MIB);
        console.info(`peak memory grown by ${grown} MiB (${answers})`);
        expect(grown).toBeLessThan(128);
      } finally {
        rules.child.kill();
        ai.server.closeAllConnections();
        ai.server.close();
      }
    },
    60_000,
  );
});
