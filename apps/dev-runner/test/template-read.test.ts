import { afterEach, describe, expect, it } from "vitest";
import { MemorySampleBudgetStore } from "@my-wife/budget";
import { loadConfig } from "@my-wife/config";
import type { EventEnvelope } from "@my-wife/contracts";
import { createMailauthVerifier, MemoryIngestStore } from "@my-wife/ingest";
import {
  BANK_DKIM_DOMAIN,
  BANK_SENDER,
  createDkimKey,
  dkimDnsResolver,
  signEmail,
} from "@my-wife/test-kit";
import { startAll, type Runner } from "../src/runner";

const SECRET = "ingest-secret-for-tests";
const USER = "0190a0a0-0000-7000-8000-0000000000f3";
const TOKEN = "demo";
const NOW = new Date("2026-11-26T03:00:00.000Z");
const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });

type Ai = NonNullable<NonNullable<Parameters<typeof startAll>[1]>["ai"]>;

/** A scripted fake model: reads the facts from the mail it is given, as a real one would. */
const fakeReader: NonNullable<Ai["provider"]> = {
  id: "fake",
  async complete({ userText }) {
    const line = (label: string) => new RegExp(`${label}: (.+)`).exec(userText)?.[1]?.trim() ?? "";
    const [date, time] = line("Booked at").split(" ");
    const fields = {
      amountVnd: Number(line("Value").replace(/\D/g, "")),
      direction: "in",
      reference: line("Trace"),
      occurredAt: `${date?.split("/").reverse().join("-")}T${time}+07:00`,
      accountTail: line("Card").replace(/\D/g, ""),
    };
    return { text: JSON.stringify({ fields, confidence: 0.99 }), toolCalls: [] };
  },
};

let runner: Runner | undefined;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
});

describe("template.read_requested in the dev runner (#975)", () => {
  it("reaches ai, and the answer lets a test check pass on an unknown layout", async () => {
    const budget = new MemorySampleBudgetStore();
    const receipts = new MemoryIngestStore();
    const bankKey = createDkimKey();
    const events: EventEnvelope[] = [];
    runner = await startAll(config, {
      ephemeralPorts: true,
      onEvent: (e) => void events.push(e),
      budget: { store: budget, sampleAccounts: true },
      ai: { provider: fakeReader },
      ingest: {
        secret: SECRET,
        store: receipts,
        now: () => NOW,
        verifyDkim: createMailauthVerifier(
          dkimDnsResolver([{ domain: BANK_DKIM_DOMAIN, selector: bankKey.selector, key: bankKey }]),
        ),
        senderMap: [
          { senderKey: "bank", senderAddress: BANK_SENDER, dkimDomain: BANK_DKIM_DOMAIN },
        ],
        users: {
          resolve: async (t) => (t === TOKEN ? { userId: USER, emailConsent: true } : null),
        },
      },
    });
    await runner.publish({
      id: "e0",
      type: "onboarding.step_completed",
      occurredAt: NOW.toISOString(),
      userId: USER,
      schemaVersion: 1,
      payload: { step: "qa_templates", skipped: true },
    } as EventEnvelope);
    const account = () => budget.get(USER)!.accounts[0]!;
    const settings = `${runner.urls.ingest}/bank-mail-settings`;
    const headers = { "x-user-id": USER, "content-type": "application/json" };
    const saved = await fetch(`${settings}/${account().id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ senderAddress: BANK_SENDER }),
    });
    expect(saved.status).toBe(200);
    const { data } = (await saved.json()) as { data: { bankAccountHint: string } };
    const started = await fetch(`${settings}/${account().id}/test`, {
      method: "POST",
      headers: { "x-user-id": USER },
    });
    expect(started.status).toBe(200);

    const raw = await signEmail(
      [
        `From: Example Bank <${BANK_SENDER}>`,
        `To: u-${TOKEN}@in.example.test`,
        "Subject: A layout nobody registered",
        `Date: ${NOW.toUTCString()}`,
        `Message-ID: <unknown-1@${BANK_DKIM_DOMAIN}>`,
        "MIME-Version: 1.0",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        `Card: ****${data.bankAccountHint}`,
        "Value: 10,000 VND",
        "Booked at: 26/11/2026 10:00:00",
        "Trace: FT26330000777",
        "",
      ].join("\r\n"),
      { domain: BANK_DKIM_DOMAIN, key: bankKey, signTime: NOW },
    );
    const delivered = await fetch(`${runner.urls.ingest}/webhook/inbound-email`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": SECRET },
      body: JSON.stringify({
        toAddress: `u-${TOKEN}@in.example.test`,
        rawBase64: Buffer.from(raw).toString("base64"),
        sizeBytes: Buffer.byteLength(raw),
      }),
    });
    expect(delivered.status).toBe(200);

    await expect
      .poll(async () => {
        const res = await fetch(settings, { headers });
        const body = (await res.json()) as { data: { settings: { testState: string }[] } };
        return body.data.settings[0]?.testState;
      })
      .toBe("read");
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["template.read_requested", "receipt.test_read"]),
    );
    // A test receipt is only read, never booked.
    expect(events.map((e) => e.type)).not.toContain("receipt.parsed");
    expect(account().emailNotificationsConfirmed).toBe(true);
  });
});
