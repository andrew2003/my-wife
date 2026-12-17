import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  ForwardingAddressResponseSchema,
  ForwardingPendingResponseSchema,
  parseEvent,
  type EventEnvelope,
} from "@my-wife/contracts";
import {
  createApp,
  createMailauthVerifier,
  createRuntimeDeps,
  mailDomainOf,
  MemoryBankMailStore,
  MemoryForwardingAddressStore,
  MemoryForwardingStore,
  MemoryIngestStore,
} from "../src/index";
import { BANK_ADDRESS, BANK_DOMAIN, buildMail, testResolver } from "./fixtures";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const SECRET = "test-ingest-secret";
const START = Date.parse("2026-11-26T04:00:00.000Z");
const HOUR = 3_600_000;
const ADDRESS_FORMAT = /^u-[0-9a-f]{20}@in\.example\.test$/;
const GMAIL = "forwarding-noreply@bank.test";

/** Identity as the service reads it: consent, sender map and settings. */
function fakeIdentity() {
  const state = {
    consented: new Set(["user-a", "user-b"]),
    senders: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
    down: false,
    calls: [] as string[],
  };
  const fetch = async (url: string, init: { headers: Record<string, string> }) => {
    const userId = init.headers["x-user-id"]!;
    const path = new URL(url).pathname;
    state.calls.push(`${path} ${userId}`);
    if (state.down) return new Response("{}", { status: 503 });
    const data =
      path === "/consents/email/check"
        ? { kind: "email", granted: state.consented.has(userId) }
        : path === "/sender-map"
          ? { entries: state.senders }
          : path === "/settings"
            ? { values: { "ingest.hold_match_window_hours": 48 } }
            : null;
    return new Response(JSON.stringify({ ok: true, data }), { status: data ? 200 : 404 });
  };
  return { state, fetch };
}

function world(over: { secret?: string; mailDomain?: string | null } = {}) {
  const identity = fakeIdentity();
  const addresses = new MemoryForwardingAddressStore();
  const forwarding = new MemoryForwardingStore();
  const store = new MemoryIngestStore();
  const events: EventEnvelope[] = [];
  const clock = { ms: START };
  const start = () =>
    createApp(config, {
      ingest: {
        ...createRuntimeDeps({
          identityUrl: "http://identity",
          budgetUrl: "http://budget",
          bankMail: new MemoryBankMailStore(),
          fetch: identity.fetch,
          addresses,
          forwarding,
          store,
          publish: async (e) => {
            const parsed = parseEvent(e);
            if (!parsed.success) throw new Error(parsed.error);
            events.push(parsed.data);
          },
          secret: over.secret ?? SECRET,
          mailDomain: over.mailDomain === undefined ? "in.example.test" : over.mailDomain,
          verifyDkim: createMailauthVerifier(testResolver),
          now: () => new Date(clock.ms),
        }),
        forwardingSenders: [{ senderAddress: GMAIL, dkimDomain: BANK_DOMAIN }],
      },
    });
  return { identity, addresses, forwarding, store, events, clock, start };
}

type App = Awaited<ReturnType<typeof createApp>>;
const as = (app: App, userId: string, url: string) =>
  app.inject({ method: "GET", url, headers: { "x-user-id": userId } });
const addressOf = async (app: App, userId: string) =>
  (await as(app, userId, "/forwarding/address")).json().data.address as string;

async function deliver(app: App, to: string, mail: Parameters<typeof buildMail>[0] = {}) {
  const raw = await buildMail(mail);
  return app.inject({
    method: "POST",
    url: "/webhook/inbound-email",
    headers: { "x-ingest-secret": SECRET },
    payload: { toAddress: to, rawBase64: raw.toString("base64"), sizeBytes: raw.length },
  });
}

const confirmation = (code: string) => ({
  from: GMAIL,
  // The subject Gmail sends carries the code in front.
  subject: `(#${code}) Gmail Forwarding Confirmation - Receive Mail from someone@example.test`,
  body: `someone@example.test has requested to forward mail.\r\nConfirmation code: ${code}\r\n`,
});

describe("GET /forwarding/address", () => {
  it("returns the same private address on every read and after a restart", async () => {
    const w = world();
    const app = await w.start();
    const res = await as(app, "user-a", "/forwarding/address");
    expect(res.statusCode).toBe(200);
    const body = ForwardingAddressResponseSchema.parse(res.json());
    expect(body).toMatchObject({
      ok: true,
      data: { pendingConfirmationCode: null, confirmationExpiresAt: null },
    });
    const address = res.json().data.address as string;
    expect(address).toMatch(ADDRESS_FORMAT);
    expect(await addressOf(app, "user-a")).toBe(address);
    await app.close();
    expect(await addressOf(await w.start(), "user-a")).toBe(address);
  });

  it("gives one address when the first reads race", async () => {
    const app = await world().start();
    const all = await Promise.all(Array.from({ length: 5 }, () => addressOf(app, "user-a")));
    expect(new Set(all).size).toBe(1);
  });

  it("gives two users different addresses and keeps each code to its owner", async () => {
    const app = await world().start();
    const a = await addressOf(app, "user-a");
    const b = await addressOf(app, "user-b");
    expect(a).not.toBe(b);
    expect((await deliver(app, a, confirmation("482913771"))).statusCode).toBe(200);
    for (const url of ["/forwarding/address", "/forwarding/pending"]) {
      const other = await as(app, "user-b", url);
      expect(other.body).not.toContain("482913771");
      expect(other.body).not.toContain(a);
      expect(other.json().data.pendingConfirmationCode).toBeNull();
    }
    expect(await addressOf(app, "user-b")).toBe(b);
  });

  it.each(["/forwarding/address", "/forwarding/pending"])("needs a user for %s", async (url) => {
    const app = await world().start();
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
  });

  it("answers 503 while no mail domain is configured", async () => {
    const app = await world({ mailDomain: null }).start();
    const res = await as(app, "user-a", "/forwarding/address");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: "ingest.forwarding_unavailable" } });
  });

  it.each([
    ["example.test", "in.example.test"],
    [" Example.TEST. ", "in.example.test"],
    ["", null],
    [undefined, null],
    ["not a domain", null],
  ])("derives the mail domain from DOMAIN %j", (domain, expected) => {
    expect(mailDomainOf(domain)).toBe(expected);
  });
});

describe("Gmail confirmation code", () => {
  it.each([
    ["at once", 0, "482913771"],
    ["one minute before the ttl", 24 * HOUR - 60_000, "482913771"],
    ["after the ttl", 24 * HOUR + 1, null],
  ])("is read %s", async (_name, after, code) => {
    const w = world();
    const app = await w.start();
    const address = await addressOf(app, "user-a");
    await deliver(app, address, confirmation("482913771"));
    w.clock.ms = START + after;
    const expiresAt = code ? new Date(START + 24 * HOUR).toISOString() : null;

    const read = await as(app, "user-a", "/forwarding/address");
    expect(ForwardingAddressResponseSchema.parse(read.json())).toMatchObject({
      data: { address, pendingConfirmationCode: code, confirmationExpiresAt: expiresAt },
    });
    const pending = await as(app, "user-a", "/forwarding/pending");
    expect(ForwardingPendingResponseSchema.parse(pending.json())).toEqual({
      ok: true,
      data: {
        pendingConfirmationCode: code,
        confirmationLink: null,
        confirmationExpiresAt: expiresAt,
      },
    });
  });
});

describe("inbound mail with identity behind it", () => {
  it("finds the user of an address whatever the case of the recipient", async () => {
    const app = await world().start();
    const address = await addressOf(app, "user-a");
    const res = await deliver(app, address.toUpperCase(), confirmation("482913771"));
    expect(res.statusCode).toBe(200);
  });

  it("answers unknown_address for a token nobody holds", async () => {
    const app = await world().start();
    const res = await deliver(app, "u-00000000000000000000@in.example.test");
    expect(res.statusCode).toBe(404);
  });

  it("rejects mail with no_consent and stores nothing", async () => {
    const w = world();
    const app = await w.start();
    const address = await addressOf(app, "user-a");
    w.identity.state.consented.delete("user-a");
    const res = await deliver(app, address);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: "no_consent" } });
    expect(w.store.size()).toBe(0);
    expect(w.events.map((e) => e.type)).toEqual(["receipt.rejected"]);
  });

  it("uses the sender map of identity as it is when the mail arrives", async () => {
    const w = world();
    const app = await w.start();
    const address = await addressOf(app, "user-a");
    // A mapped sender whose DKIM domain the signature does not match is rejected.
    w.identity.state.senders = [
      { senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: "elsewhere.test" },
    ];
    expect((await deliver(app, address)).json()).toMatchObject({
      error: { code: "dkim_invalid" },
    });
    w.identity.state.senders = [
      { senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN },
    ];
    expect((await deliver(app, address)).json()).toMatchObject({
      data: { state: "needs_confirmation" },
    });
    expect(w.events.map((e) => e.type)).toEqual([
      "receipt.rejected",
      "receipt.unknown",
      "template.read_requested",
    ]);
    expect(w.events[1]).toMatchObject({ userId: "user-a", payload: { sender: "bank" } });
  });

  it("answers 503 and stores nothing while identity cannot be read", async () => {
    const w = world();
    const app = await w.start();
    const address = await addressOf(app, "user-a");
    w.identity.state.down = true;
    const res = await deliver(app, address);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: "ingest.identity_unavailable" } });
    expect(w.store.size()).toBe(0);
    expect(w.events).toEqual([]);
  });

  it("refuses every webhook call while no secret is configured", async () => {
    const app = await world({ secret: "" }).start();
    const res = await app.inject({
      method: "POST",
      url: "/webhook/inbound-email",
      headers: { "x-ingest-secret": "" },
      payload: { toAddress: "a@b", rawBase64: "eA==", sizeBytes: 1 },
    });
    expect(res.statusCode).toBe(401);
  });
});
