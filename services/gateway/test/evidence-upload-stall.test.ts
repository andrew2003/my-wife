import { request, type ClientRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { createApp, SESSION_COOKIE, type GatewayOptions } from "../src/index";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const MIB = 1024 * 1024;
const ANSWER = "/api/faults/f1/answer";
/** Two of these do not fit in the 54 MiB budget together. */
const big = Buffer.from(JSON.stringify({ data: "a".repeat(29 * MIB) }));
const small = Buffer.from(JSON.stringify({ data: "a" }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(uploadTimeouts?: GatewayOptions["uploadTimeouts"], hold = false) {
  let open = () => {};
  const gate = hold ? new Promise<void>((resolve) => (open = resolve)) : Promise.resolve();
  const bodies: number[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    if (url === "http://identity/sessions/verify") {
      return Response.json({ ok: true, data: { user: { id: "u1", role: "user" } } });
    }
    bodies.push((await new Response(init.body).arrayBuffer()).byteLength);
    await gate;
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const app = createApp(
    config,
    {},
    {
      fetch: fetchFn,
      uploadTimeouts,
      upstreams: {
        identity: "http://identity",
        budget: "http://budget",
        schedule: "http://schedule",
        rules: "http://rules",
      },
    },
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => {
    open();
    app.server.closeAllConnections();
    return app.close();
  });
  const { port } = app.server.address() as AddressInfo;

  /** An upload that declares `declared` bytes; the caller decides what is sent, and when. */
  function start(declared: number) {
    let client!: ClientRequest;
    const response = new Promise<number>((resolve, reject) => {
      client = request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: ANSWER,
          headers: {
            "content-type": "application/json",
            "content-length": declared,
            cookie: `${SESSION_COOKIE}=good`,
          },
        },
        (res: IncomingMessage) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      client.on("error", reject);
    });
    response.catch(() => {});
    cleanups.push(() => client.destroy());
    return { client, response };
  }
  const upload = (body: Buffer) => {
    const sent = start(body.length);
    sent.client.end(body);
    return sent.response;
  };
  return { bodies, start, upload, open: () => open() };
}

const reached = async (bodies: number[], count: number) => {
  while (bodies.length < count) await sleep(5);
};

describe("gateway evidence upload that stalls", () => {
  it("answers 408 and frees the budget when the body stops arriving", async () => {
    const { bodies, start, upload } = await setup({ idleMs: 150, totalMs: 10_000 });
    const stalled = start(big.length);
    stalled.client.write(big.subarray(0, 100));
    await sleep(30);
    expect(await upload(big)).toBe(503);

    expect(await stalled.response).toBe(408);
    expect(await upload(big)).toBe(200);
    expect(bodies).toEqual([big.length]);
  });

  it("frees the budget of a body that only trickles", async () => {
    const { start, upload } = await setup({ idleMs: 200, totalMs: 500 });
    const slow = start(big.length);
    const trickle = setInterval(() => slow.client.write(" "), 40);
    cleanups.push(() => clearInterval(trickle));
    expect(await slow.response).toBe(408);
    clearInterval(trickle);
    expect(await upload(big)).toBe(200);
  });

  it("takes a body with pauses shorter than the idle timeout", async () => {
    const { bodies, start } = await setup({ idleMs: 250, totalMs: 10_000 });
    const body = Buffer.from(JSON.stringify({ data: "a".repeat(100) }));
    const slow = start(body.length);
    for (let at = 0; at < body.length; at += 20) {
      slow.client.write(body.subarray(at, at + 20));
      await sleep(60);
    }
    slow.client.end();
    expect(await slow.response).toBe(200);
    expect(bodies).toEqual([body.length]);
  });

  it("does not time out while rules is handling a received body", async () => {
    const { upload, open } = await setup({ idleMs: 50, totalMs: 100 }, true);
    const response = upload(small);
    await sleep(300);
    open();
    expect(await response).toBe(200);
  });
});

describe("gateway evidence upload that is abandoned", () => {
  it("frees the budget when the client leaves before the body is complete", async () => {
    const { start, upload } = await setup();
    const left = start(big.length);
    left.client.write(big.subarray(0, 100));
    await sleep(30);
    left.client.destroy();
    await sleep(30);
    expect(await upload(big)).toBe(200);
  });

  it("keeps the share until rules is done when the client leaves", async () => {
    const { bodies, start, upload, open } = await setup(undefined, true);
    const left = start(big.length);
    left.client.end(big);
    await reached(bodies, 1);
    left.client.destroy();
    await sleep(50);
    expect(await upload(big)).toBe(503);

    open();
    await sleep(50);
    expect(await upload(big)).toBe(200);
  });
});
