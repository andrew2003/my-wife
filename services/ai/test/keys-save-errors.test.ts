import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { SaveKeyResponseSchema } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { InMemoryLlmKeyStore, type LlmKeyStore } from "../src/keys";

const SECRET = "SECRETSECRET1234";
const KEY = `sk-ant-api03-${SECRET}`;

async function setup(opts: { secrets?: boolean; keyStore?: LlmKeyStore } = {}) {
  const logs: string[] = [];
  const app = await createApp(
    loadConfig({
      SESSION_SECRET: "x".repeat(32),
      LOG_LEVEL: "debug",
      ...(opts.secrets === false ? {} : { SECRETS_MASTER_KEY: randomBytes(32).toString("base64") }),
    }),
    {
      keyStore: opts.keyStore ?? new InMemoryLlmKeyStore(),
      modelCatalog: { listModels: async () => ["claude-sonnet-1"] },
      readSettings: async () => ({}),
      logStream: new Writable({
        write(chunk, _enc, done) {
          logs.push(String(chunk));
          done();
        },
      }),
    },
  );
  return { app, logs };
}

type Case = {
  name: string;
  status: number;
  code: string;
  payload: string;
  contentType?: string;
  secrets?: boolean;
  keyStore?: LlmKeyStore;
};

const brokenStore = () => {
  const store = new InMemoryLlmKeyStore();
  store.put = async () => {
    throw new Error(`write failed for ${KEY}`);
  };
  return store;
};

const CASES: Case[] = [
  {
    name: "unknown provider",
    status: 422,
    code: "ai.provider_unknown",
    payload: JSON.stringify({ apiKey: `mystery-${SECRET}` }),
  },
  {
    name: "no secrets store",
    status: 503,
    code: "ai.secrets_unavailable",
    payload: JSON.stringify({ apiKey: KEY }),
    secrets: false,
  },
  {
    name: "an extra field",
    status: 400,
    code: "ai.invalid_request",
    payload: JSON.stringify({ apiKey: KEY, provider: "anthropic" }),
  },
  { name: "no body", status: 400, code: "ai.invalid_request", payload: "" },
  {
    name: "broken JSON",
    status: 400,
    code: "ai.invalid_request",
    payload: `{"apiKey": ${KEY}`,
  },
  {
    name: "an unsupported content type",
    status: 415,
    code: "ai.invalid_request",
    payload: KEY,
    contentType: "application/xml",
  },
  {
    name: "a failing key store",
    status: 500,
    code: "ai.key_save_failed",
    payload: JSON.stringify({ apiKey: KEY }),
    keyStore: brokenStore(),
  },
];

describe("POST /keys errors", () => {
  it.each(CASES)("$name: $status $code in the contract shape, without the key", async (c) => {
    const { app, logs } = await setup({ secrets: c.secrets, keyStore: c.keyStore });
    const res = await app.inject({
      method: "POST",
      url: "/keys",
      headers: { "x-user-id": "u1", "content-type": c.contentType ?? "application/json" },
      payload: c.payload,
    });
    await app.close();
    expect(res.statusCode).toBe(c.status);
    expect(SaveKeyResponseSchema.parse(res.json())).toEqual({
      ok: false,
      error: { code: c.code },
    });
    expect(res.body).not.toContain(SECRET);
    expect(logs.join("")).not.toContain(SECRET);
  });
});
