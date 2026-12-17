import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  BankMailSettingListResponseSchema,
  ForwardingAddressResponseSchema,
  ForwardingPendingResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createDkimKey, dkimDnsResolver, signEmail } from "@my-wife/test-kit";
import { createMailauthVerifier } from "@my-wife/ingest";
import { startAll, type Runner } from "../src/runner";

const config = loadConfig({ SESSION_SECRET: "s".repeat(40), LOG_LEVEL: "silent" });
const SECRET = "dev-runner-ingest-secret";
let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("inbound mail in the dev runner", () => {
  it("serves the address and reads consent and sender map from identity", async () => {
    const key = createDkimKey();
    const events: EventEnvelope[] = [];
    runner = await startAll(config, {
      ephemeralPorts: true,
      env: {},
      onEvent: (e) => void events.push(e),
      ingest: {
        secret: SECRET,
        verifyDkim: createMailauthVerifier(
          dkimDnsResolver([{ domain: "bank.test", selector: key.selector, key }]),
        ),
      },
    });
    const { identity, ingest } = runner.urls;
    const headers = { "content-type": "application/json", "x-user-id": "u-mail" };

    const read = await fetch(`${ingest}/forwarding/address`, { headers });
    const { data } = ForwardingAddressResponseSchema.parse(await read.json()) as {
      data: { address: string };
    };
    expect(data.address).toMatch(/^u-[0-9a-f]{20}@in\./);
    const pending = await fetch(`${ingest}/forwarding/pending`, { headers });
    ForwardingPendingResponseSchema.parse(await pending.json());

    const send = async (messageId: string) => {
      const raw = await signEmail(
        [
          "From: Bank <alerts@bank.test>",
          `To: ${data.address}`,
          "Subject: Balance notice",
          `Message-ID: <${messageId}>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Debit: 150,000 VND",
          "",
        ].join("\r\n"),
        { domain: "bank.test", key, signTime: new Date() },
      );
      const res = await fetch(`${ingest}/webhook/inbound-email`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": SECRET },
        body: JSON.stringify({
          toAddress: data.address,
          rawBase64: Buffer.from(raw).toString("base64"),
          sizeBytes: Buffer.byteLength(raw),
        }),
      });
      return (await res.json()) as { error?: { code: string }; data?: { state: string } };
    };

    expect((await send("m1@bank.test")).error?.code).toBe("no_consent");

    const consent = await fetch(`${identity}/consents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "email", textVersion: 99 }),
    });
    expect(consent.status).toBe(200);
    const mapped = await fetch(`${identity}/admin/sender-map`, {
      method: "PUT",
      headers: { ...headers, "x-user-id": "u-admin", "x-user-role": "admin" },
      body: JSON.stringify({
        senderKey: "bank",
        senderAddress: "alerts@bank.test",
        dkimDomain: "bank.test",
      }),
    });
    expect(mapped.status).toBe(201);

    expect((await send("m2@bank.test")).data?.state).toBe("needs_confirmation");
    expect(events.find((e) => e.type === "receipt.unknown")).toMatchObject({
      userId: "u-mail",
      payload: { sender: "bank" },
    });
  });
});

describe("bank-mail settings in the dev runner", () => {
  it("serves the routes and checks the account against budget", async () => {
    runner = await startAll(config, { ephemeralPorts: true, env: {} });
    const { ingest } = runner.urls;
    const headers = { "content-type": "application/json", "x-user-id": "u-bank" };
    const list = await fetch(`${ingest}/bank-mail-settings`, { headers });
    expect(BankMailSettingListResponseSchema.parse(await list.json())).toEqual({
      ok: true,
      data: { settings: [] },
    });
    // The user has entered no account, so no id is theirs.
    const saved = await fetch(`${ingest}/bank-mail-settings/acc-1`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ senderAddress: "alerts@bank.test" }),
    });
    expect(saved.status).toBe(404);
  });
});
