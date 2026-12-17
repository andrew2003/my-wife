import { beforeEach, describe, expect, it } from "vitest";
import { parseEvent, type EventEnvelope } from "@my-wife/contracts";
import { createMailauthVerifier } from "../src/dkim";
import { MemoryForwardingStore } from "../src/forwarding";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { MemoryIngestStore } from "../src/store";
import {
  BASIC_BANK_TEMPLATE,
  fingerprintTemplate,
  type RegisteredTemplate,
} from "../src/templates";
import {
  BANK_ADDRESS,
  BANK_DOMAIN,
  buildMail,
  DEBIT_BODY,
  SUBJECT,
  testResolver,
  type MailOptions,
} from "./fixtures";

const NOW = new Date("2026-11-26T04:00:00.000Z");
const FORWARDER = "forwarding-noreply@bank.test";
const OTHER = "someone@other.test";
const FORWARDING_MAIL = {
  subject: "Gmail Forwarding Confirmation - Receive Mail from someone@example.test",
  body: "Confirmation code: 123456789",
};

const registered: RegisteredTemplate = {
  ...BASIC_BANK_TEMPLATE,
  senderKey: "bank",
  fingerprint: fingerprintTemplate({ sender: BANK_ADDRESS, subject: SUBJECT, body: DEBIT_BODY }),
};

let events: EventEnvelope[];
let store: MemoryIngestStore;
let forwarding: MemoryForwardingStore;
let deps: PipelineDeps;
let seq = 0;

beforeEach(() => {
  events = [];
  seq = 0;
  store = new MemoryIngestStore();
  forwarding = new MemoryForwardingStore();
  deps = {
    store,
    forwarding,
    forwardingSenders: [{ senderAddress: FORWARDER, dkimDomain: BANK_DOMAIN }],
    verifyDkim: createMailauthVerifier(testResolver),
    users: { resolve: async () => ({ userId: "user-1", emailConsent: true }) },
    senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
    templates: [registered],
    publish: async (e) => {
      const parsed = parseEvent(e);
      if (!parsed.success) throw new Error(parsed.error);
      events.push(parsed.data);
    },
    newId: () => `id-${++seq}`,
    settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72 },
  };
});

const run = (raw: Buffer) =>
  processInbound({ toAddress: "u-tok123@in.example.test", raw }, deps, NOW);

const prepend = (lines: string, raw: Buffer) => Buffer.concat([Buffer.from(lines), raw]);
const append = (lines: string, raw: Buffer) =>
  Buffer.from(raw.toString().replace("\r\n\r\n", `\r\n${lines}\r\n`));

const paths = [
  { path: "bank mail", sender: BANK_ADDRESS, mail: {} as MailOptions },
  { path: "forwarding confirmation", sender: FORWARDER, mail: FORWARDING_MAIL as MailOptions },
];

describe.each(paths)("From header of a $path", ({ sender, mail }) => {
  const expectRefused = async (raw: Buffer) => {
    expect(await run(raw)).toEqual({
      state: "rejected",
      receiptId: "id-1",
      reason: "sender_unknown",
    });
    expect(events).toMatchObject([{ type: "receipt.rejected", payload: { sender: null } }]);
    expect(await store.findById("id-1")).toBeNull();
    expect(await forwarding.findPending("user-1", NOW)).toBeNull();
  };
  const signed = (fromLines?: string[]) => buildMail({ from: sender, ...mail, fromLines });

  it.each([
    ["a second line in front", (s: string) => `From: ${s}\r\n`],
    ["a second line of another address in front", () => `From: ${OTHER}\r\n`],
    ["an upper-case second line", (s: string) => `FROM: ${s}\r\n`],
    ["a space before the colon", (s: string) => `From : ${s}\r\n`],
    ["a tab before the colon", (s: string) => `from\t: ${s}\r\n`],
    ["a folded second line", (s: string) => `From:\r\n <${s}>\r\n`],
    ["a fold before the colon", (s: string) => `From\r\n : ${s}\r\n`],
    ["a bare LF line ending", (s: string) => `From: ${s}\n`],
    ["a bare CR in another header", (s: string) => `X-Note: a\rFrom: ${s}\r\n`],
    ["an mbox-style line", (s: string) => `From ${s}\r\n`],
    ["a line that is no header field", () => `not a header\r\n`],
  ])("refuses a signed mail with %s", async (_name, lines) => {
    await expectRefused(prepend(lines(sender), await signed()));
  });

  it("refuses a second line added below the signed one", async () => {
    await expectRefused(append(`From: ${OTHER}\r\n`, await signed()));
  });

  it.each([
    ["no From line", () => []],
    ["two signed From lines", (s: string) => [`From: ${s}`, `From: ${s}`]],
    ["two addresses", (s: string) => [`From: ${s}, ${OTHER}`]],
    ["two bracketed addresses", (s: string) => [`From: A <${s}> <${OTHER}>`]],
    ["an address as the display name", (s: string) => [`From: ${OTHER} <${s}>`]],
    ["a group", (s: string) => [`From: Bank: ${s};`]],
    ["an empty group", () => ["From: Bank:;"]],
    ["a group next to an address", (s: string) => [`From: Others:;, ${s}`]],
    ["no address", () => ["From: Bank"]],
    ["an empty value", () => ["From:"]],
    ["an unclosed quote", (s: string) => [`From: "Bank <${s}>`]],
    ["text after the address", (s: string) => [`From: Bank <${s}> extra`]],
  ])("refuses %s", async (_name, lines) => {
    await expectRefused(await signed(lines(sender)));
  });

  it.each([
    ["a bare address", (s: string) => [`From: ${s}`]],
    ["a folded value", (s: string) => ["From: Bank", ` <${s}>`]],
    ["an upper-case name and address", (s: string) => [`FROM: <${s.toUpperCase()}>`]],
    ["a space before the colon", (s: string) => [`From : Bank <${s}>`]],
    ["a quoted name with separators", (s: string) => [`From: "Bank, Inc: <x@y.test>" <${s}>`]],
    ["an encoded name", (s: string) => [`From: =?UTF-8?B?TmfDom4gaMOgbmc=?= <${s}>`]],
    ["a comment", (s: string) => [`From: ${s} (Bank, alerts)`]],
  ])("still accepts %s", async (_name, lines) => {
    expect(await run(await signed(lines(sender)))).not.toMatchObject({ state: "rejected" });
    expect(await store.findById("id-1")).not.toBeNull();
  });

  it("refuses a mail whose DKIM check saw another From address", async () => {
    deps.verifyDkim = async () => ({ result: "pass", domain: BANK_DOMAIN, headerFrom: [OTHER] });
    expect(await run(await signed())).toMatchObject({ state: "rejected", reason: "dkim_invalid" });
    expect(await forwarding.findPending("user-1", NOW)).toBeNull();
  });
});
