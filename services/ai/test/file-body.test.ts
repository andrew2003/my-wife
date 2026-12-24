import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ProviderEvidenceReadModel } from "../src/evidence";
import { fileBody, fileData } from "../src/llm/file-body";
import { ProviderVisionModel } from "../src/wake";

const MIB = 1024 * 1024;

/** Sends the request to a local server; what arrived and the declared length. */
async function arrived(file: Buffer) {
  let got = { text: "", length: "" };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      got = { text: Buffer.concat(chunks).toString(), length: req.headers["content-length"] ?? "" };
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const send = fileBody({ before: "a", data: `data:x;base64,${fileData(file)}`, after: "é" }, file);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bodies = [];
  // Twice: a retry sends the whole body again.
  for (let i = 0; i < 2; i++) {
    const part = send();
    bodies.push(part.body);
    await fetch(url, { method: "POST", redirect: "error", ...part });
    expect(Number(got.length)).toBe(Buffer.byteLength(got.text));
    expect(JSON.parse(got.text)).toEqual({
      before: "a",
      data: `data:x;base64,${file.toString("base64")}`,
      after: "é",
    });
  }
  server.close();
  return bodies;
}

describe("a model request that carries a file", () => {
  it("sends a large file as a stream, so no copy of its base64 is held", async () => {
    for (const body of await arrived(Buffer.alloc(3 * MIB + 1, 200)))
      expect(body).toBeInstanceOf(ReadableStream);
  });

  it("sends a small one as text", async () => {
    for (const body of await arrived(Buffer.from("small"))) expect(typeof body).toBe("string");
  });
});

describe("the models that send a file", () => {
  const file = Buffer.alloc(2 * MIB, 1);
  file.set([0xff, 0xd8, 0xff]);
  /** The body of the one call made, as sent. */
  async function sent(call: (o: ConstructorParameters<typeof ProviderVisionModel>[0]) => unknown) {
    let body: unknown;
    await call({
      resolveKey: async () => ({
        provider: "anthropic",
        apiKey: "k",
        model: "claude-sonnet-4-5",
        keyId: "1",
      }),
      listModels: async () => ["claude-sonnet-4-5"],
      fetchFn: (async (_url: unknown, init: RequestInit) => {
        body = init.body;
        const reply = { content: [{ type: "text", text: '{"grade":"pass"}' }] };
        return new Response(JSON.stringify(reply));
      }) as typeof fetch,
    });
    expect(body).toBeInstanceOf(ReadableStream);
    const text = await new Response(body as ReadableStream).text();
    expect(text).toContain(file.toString("base64"));
  }

  it("streams a large evidence file", async () => {
    await sent((o) =>
      new ProviderEvidenceReadModel({ ...o, readSettings: async () => ({}) }).read({
        userId: "u1",
        file,
        mimeType: "image/jpeg",
        faultType: "late_start",
      }),
    );
  });

  it("streams a large wake photo", async () => {
    await sent((o) =>
      new ProviderVisionModel(o).grade({
        userId: "u1",
        image: file,
        challengeKey: "ai.wake.challenge.sink",
        params: {},
      }),
    );
  });
});
