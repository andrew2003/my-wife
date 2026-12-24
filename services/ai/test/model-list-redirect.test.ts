import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createModelCatalog } from "../src/keys/model-catalog";

// Two local hosts: one stands in for the provider and redirects to the other.
const KEY = "test-key-not-real-1234";
const forwarded: IncomingHttpHeaders[] = [];
let status = 302;
let provider: Server;
let elsewhere: Server;
let providerUrl = "";

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  elsewhere = createServer((req, res) => {
    forwarded.push(req.headers);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "stolen" }], models: [{ name: "models/stolen" }] }));
  });
  const location = await listen(elsewhere);
  provider = createServer((_req, res) => {
    res.writeHead(status, { location }).end();
  });
  providerUrl = await listen(provider);
});

afterAll(() => {
  provider.close();
  elsewhere.close();
});

beforeEach(() => {
  forwarded.length = 0;
});

/** The real `fetch` with the catalog's own options, pointed at the local provider. */
const localFetch: typeof fetch = (_url, init) => fetch(providerUrl, init);

describe("listing models when the provider answers with a redirect", () => {
  it.each(["anthropic", "openai", "google", "openrouter"] as const)(
    "%s: fails and sends nothing to the redirect target",
    async (name) => {
      for (const code of [301, 302, 303, 307, 308]) {
        status = code;
        const error = await createModelCatalog(localFetch)
          .listModels(name, KEY)
          .then(
            () => null,
            (e: unknown) => e as Error,
          );
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).not.toContain(KEY);
      }
      expect(forwarded).toEqual([]);
    },
  );
});
