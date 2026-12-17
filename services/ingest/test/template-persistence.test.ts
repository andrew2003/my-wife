import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import { createDb } from "@my-wife/service-kit";
import { MemoryBankMailStore } from "../src/bank-mail";
import { createMailauthVerifier } from "../src/dkim";
import { openIngestStores } from "../src/drizzle-receipts";
import { MemoryForwardingStore } from "../src/forwarding";
import { MemoryForwardingAddressStore } from "../src/forwarding-address";
import {
  confirmTemplateRead,
  handleTemplateReadResult,
  MemoryTemplateStore,
  type LearnedTemplate,
} from "../src/learning";
import { processInbound, type PipelineDeps } from "../src/pipeline";
import { createRuntimeDeps } from "../src/runtime";
import { parseKeyring } from "../src/sealed";
import { MemoryIngestStore } from "../src/store";
import { BANK_ADDRESS, BANK_DOMAIN, buildMail, DEBIT_BODY, testResolver } from "./fixtures";

const url = process.env.DATABASE_URL;
const NOW = new Date("2026-11-26T04:00:00.000Z");
const ring = parseKeyring({ currentKeyId: "k1", masterKey: randomBytes(32).toString("base64") });
// This file's own users: other persistence tests share the database.
const USER = "tp-user-1";
const OTHER = "tp-user-2";

const bodyWith = (ref: string) => DEBIT_BODY.replace("FT26330ABC123", ref);
const broken = (ref: string) => bodyWith(ref).replace("Debit: 150,000 VND", "Debit: n/a VND");

it("the runtime learns into the template store it is given", () => {
  const templates = new MemoryTemplateStore();
  const deps = createRuntimeDeps({
    identityUrl: "http://identity.test",
    budgetUrl: "http://budget.test",
    bankMail: new MemoryBankMailStore(),
    addresses: new MemoryForwardingAddressStore(),
    forwarding: new MemoryForwardingStore(),
    store: new MemoryIngestStore(),
    templates,
    publish: async () => undefined,
    secret: "s",
    mailDomain: null,
  });
  expect(deps.learning?.templates).toBe(templates);
});

// Runs against the shared stack with a per-branch database; skipped only without DATABASE_URL.
describe.skipIf(!url)("learned templates (PostgreSQL)", () => {
  const admin = async <T>(fn: (db: ReturnType<typeof createDb>["db"]) => Promise<T>) => {
    const handle = createDb(url!);
    try {
      return await fn(handle.db);
    } finally {
      await handle.close();
    }
  };
  const clear = () =>
    admin(async (db) => {
      for (const table of ["raw_email", "receipt", "receipt_template"])
        await db.execute(sql.raw(`DELETE FROM ingest.${table} WHERE user_id LIKE 'tp-%'`));
    });
  beforeAll(async () => {
    await (await openIngestStores(url!, ring)).close();
  });
  beforeEach(clear);
  afterAll(clear);

  let seq = 0;
  let events: EventEnvelope[] = [];

  /** One run of the service: new connections and dependencies, only the database survives. */
  async function inProcess<T>(
    settings: Partial<PipelineDeps["settings"]>,
    fn: (deps: PipelineDeps, send: typeof sendTo) => Promise<T>,
  ): Promise<T> {
    const stores = await openIngestStores(url!, ring);
    events = [];
    const deps: PipelineDeps = {
      store: stores.receipts,
      verifyDkim: createMailauthVerifier(testResolver),
      users: { resolve: async (token) => ({ userId: token, emailConsent: true }) },
      senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
      templates: [],
      learning: { templates: stores.templates },
      publish: async (e) => void events.push(e),
      newId: () => `tp-id-${++seq}`,
      settings: { maxEmailBytes: 1048576, holdMatchWindowHours: 72, ...settings },
    };
    try {
      return await fn(deps, sendTo);
    } finally {
      await stores.close();
    }
  }
  const sendTo = async (deps: PipelineDeps, user: string, body: string) => {
    const raw = await buildMail({ messageId: `tp${++seq}@bank.test`, body });
    const out = await processInbound({ toAddress: `u-${user}@in.example.test`, raw }, deps, NOW);
    if (out.state === "unknown_address") throw new Error("unknown address");
    return out;
  };

  /** A first mail read by the model and confirmed by the user. */
  async function learn(deps: PipelineDeps, user: string) {
    const first = await sendTo(deps, user, DEBIT_BODY);
    await handleTemplateReadResult(
      deps,
      {
        id: "tp-res",
        type: "ai.template_read_result",
        occurredAt: NOW.toISOString(),
        userId: user,
        schemaVersion: 1,
        payload: {
          receiptId: first.receiptId,
          confidence: 0.9,
          fields: {
            amountVnd: 150000,
            direction: "out",
            currency: "VND",
            reference: "FT26330ABC123",
            accountTail: "1234",
            memo: "MW-C1W1-FOOD-01",
            occurredAt: "2026-11-26T10:15:30+07:00",
          },
        },
      },
      NOW,
    );
    expect(await confirmTemplateRead(deps, user, first.receiptId, NOW)).toEqual({ ok: true });
    const record = (await deps.store.findById(first.receiptId))!;
    return { fingerprint: record.fingerprint!, templateId: record.templateId! };
  }

  const types = () => events.map((e) => e.type);
  const find = (deps: PipelineDeps, user: string, fingerprint: string) =>
    deps.learning!.templates.find(user, "bank", fingerprint);

  it("reads the next mail of a confirmed layout after a restart, for its owner only", async () => {
    const { fingerprint, templateId } = await inProcess({}, (deps) => learn(deps, USER));

    await inProcess({}, async (deps, send) => {
      const next = await send(deps, USER, bodyWith("TPNEXT1"));
      expect(next.state).toBe("parsed");
      expect(types()).toEqual(["receipt.parsed"]);
      expect(events[0]?.payload).toMatchObject({
        source: "parser",
        templateId,
        templateVersion: 1,
        amountVnd: 150000,
      });

      events = [];
      const foreign = await send(deps, OTHER, bodyWith("TPNEXT2"));
      expect(foreign.state).toBe("needs_confirmation");
      expect(types()).toEqual(["receipt.unknown", "template.read_requested"]);
      expect(await find(deps, OTHER, fingerprint)).toBeNull();
    });
  });

  it("keeps the match counter, so promotion happens across restarts", async () => {
    const settings = { templatePromotionMatches: 2 };
    const { fingerprint } = await inProcess(settings, (deps) => learn(deps, USER));
    await inProcess(settings, async (deps, send) => {
      await send(deps, USER, bodyWith("TPMATCH1"));
      expect(types()).not.toContain("template.promoted");
    });
    await inProcess(settings, async (deps, send) => {
      await send(deps, USER, bodyWith("TPMATCH2"));
      expect(types()).toContain("template.promoted");
    });
    await inProcess(settings, async (deps) => {
      expect(await find(deps, USER, fingerprint)).toMatchObject({
        state: "trusted",
        matchCount: 2,
      });
    });
  });

  it("keeps the failure counter and the old parser versions across restarts", async () => {
    const settings = { templatePromotionMatches: 1, templateDemotionFailures: 2 };
    const { fingerprint } = await inProcess(settings, async (deps, send) => {
      const learned = await learn(deps, USER);
      await send(deps, USER, bodyWith("TPDEM1"));
      return learned;
    });
    await inProcess(settings, async (deps, send) => {
      await send(deps, USER, broken("TPDEM2"));
      expect(types()).not.toContain("template.demoted");
    });
    await inProcess(settings, async (deps, send) => {
      await send(deps, USER, broken("TPDEM3"));
      expect(types()).toContain("template.demoted");
    });
    await inProcess(settings, async (deps) => {
      const template = (await find(deps, USER, fingerprint))!;
      expect(template).toMatchObject({ state: "learning", version: 2, failureCount: 0 });
      expect(template.history).toEqual([{ version: 1, parserData: template.parserData }]);
    });
  });

  it("round-trips a template and isolates users with row-level security", async () => {
    const mine: LearnedTemplate = {
      id: "tp-tpl",
      userId: USER,
      senderKey: "bank",
      fingerprint: "tp-print",
      state: "trusted",
      version: 3,
      parserData: {
        amountLabel: "debit",
        direction: "out",
        refLabel: "ref",
        timeLabel: "time",
        accountLabel: "account",
        memoLabel: "content",
        utcOffsetMinutes: 420,
      },
      matchCount: 4,
      failureCount: 1,
      history: [],
    };
    await inProcess({}, async (deps) => {
      await deps.learning!.templates.save(mine);
      // The same layout of another user is a template of its own.
      await deps.learning!.templates.save({ ...mine, userId: OTHER, state: "learning" });
    });
    await inProcess({}, async (deps) => {
      expect(await find(deps, USER, "tp-print")).toEqual(mine);
      expect(await find(deps, "tp-user-3", "tp-print")).toBeNull();
      expect(await deps.learning!.templates.find(USER, "other-bank", "tp-print")).toBeNull();
    });
    for (const user of ["somebody-else", ""]) {
      const seen = await admin((db) =>
        db.transaction(async (tx) => {
          await tx.execute(sql.raw("SET LOCAL ROLE ingest_app"));
          await tx.execute(sql`SELECT set_config('app.user_id', ${user}, true)`);
          return (await tx.execute(sql.raw("SELECT * FROM ingest.receipt_template"))).rows;
        }),
      );
      expect(seen).toEqual([]);
    }
  });
});
