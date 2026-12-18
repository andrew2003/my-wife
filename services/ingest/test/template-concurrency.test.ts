import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@my-wife/contracts";
import type { PipelineDeps } from "../src/pipeline";
import {
  MemoryTemplateStore,
  recordFailure,
  recordMatch,
  type LearnedTemplate,
  type LearningSettings,
} from "../src/learning";

const NOW = new Date("2026-11-26T04:00:00.000Z");
const SETTINGS: LearningSettings = {
  promotionMatches: 2,
  demotionFailures: 1,
  firstConfirmation: true,
} as LearningSettings;

const PARSER = {
  amountLabel: "Debit",
  direction: "out" as const,
  refLabel: "Ref",
  timeLabel: "Time",
  accountLabel: "Account",
  utcOffsetMinutes: 420,
};

/** A store whose reads and writes yield, so unguarded read-modify-write cycles interleave. */
class SlowStore extends MemoryTemplateStore {
  override async find(u: string, s: string, f: string) {
    const t = await super.find(u, s, f);
    await new Promise((r) => setTimeout(r, 5));
    return t;
  }
  override async save(t: LearnedTemplate) {
    await new Promise((r) => setTimeout(r, 5));
    await super.save(t);
  }
}

function setup(tpl: LearnedTemplate) {
  const events: EventEnvelope[] = [];
  const store = new SlowStore();
  const deps = {
    learning: { templates: store },
    publish: async (e: EventEnvelope) => {
      events.push(e);
    },
    newId: () => "id-x",
  } as unknown as PipelineDeps;
  return { events, store, deps, ready: store.save(tpl) };
}

const base: LearnedTemplate = {
  id: "t1",
  userId: "u1",
  senderKey: "bank",
  fingerprint: "fp",
  state: "trusted",
  version: 1,
  parserData: PARSER,
  matchCount: 0,
  failureCount: 0,
  history: [],
};

describe("concurrent template state", () => {
  it("keeps a demotion and its history when a match is handled at the same time", async () => {
    const { deps, store, events, ready } = setup(base);
    await ready;
    await Promise.all([
      recordFailure(deps, base, SETTINGS, NOW),
      recordMatch(deps, base, SETTINGS, NOW),
    ]);
    const t = await store.find("u1", "bank", "fp");
    expect(t?.state === "learning" || t?.state === "trusted").toBe(true);
    if (events.some((e) => e.type === "template.demoted")) {
      expect(t?.version).toBe(2);
      expect(t?.history).toHaveLength(1);
    }
    expect(events.filter((e) => e.type === "template.demoted")).toHaveLength(1);
  });

  it("announces a promotion once when two matches arrive together", async () => {
    const learning: LearnedTemplate = { ...base, state: "learning", matchCount: 0 };
    const { deps, store, events, ready } = setup(learning);
    await ready;
    await Promise.all([
      recordMatch(deps, learning, SETTINGS, NOW),
      recordMatch(deps, learning, SETTINGS, NOW),
      recordMatch(deps, learning, SETTINGS, NOW),
    ]);
    expect(events.filter((e) => e.type === "template.promoted")).toHaveLength(1);
    expect((await store.find("u1", "bank", "fp"))?.matchCount).toBe(SETTINGS.promotionMatches);
  });

  it("does not lose a demotion to a stale match", async () => {
    const { deps, store, ready } = setup(base);
    await ready;
    // The match holds a copy read before the demotion; it must not write it back.
    await Promise.all([
      recordFailure(deps, base, SETTINGS, NOW),
      recordMatch(deps, base, { ...SETTINGS, promotionMatches: 99 }, NOW),
    ]);
    const t = await store.find("u1", "bank", "fp");
    expect(t?.version).toBe(2);
    expect(t?.history).toHaveLength(1);
    expect(t?.state).toBe("learning");
  });
});

describe("concurrent confirmation of one new layout", () => {
  it("points both receipts to a template that exists", async () => {
    const { confirmTemplateRead, handleTemplateReadResult } = await import("../src/learning");
    const { processInbound } = await import("../src/pipeline");
    const { MemoryIngestStore } = await import("../src/store");
    const { createMailauthVerifier } = await import("../src/dkim");
    const { BANK_ADDRESS, BANK_DOMAIN, buildMail, DEBIT_BODY, testResolver } =
      await import("./fixtures");
    const store = new MemoryIngestStore();
    const templates = new SlowStore();
    let seq = 0;
    const events: EventEnvelope[] = [];
    const deps = {
      store,
      verifyDkim: createMailauthVerifier(testResolver),
      users: { resolve: async () => ({ userId: "user-1", emailConsent: true }) },
      senderMap: [{ senderKey: "bank", senderAddress: BANK_ADDRESS, dkimDomain: BANK_DOMAIN }],
      templates: [],
      learning: { templates },
      publish: async (e: EventEnvelope) => {
        events.push(e);
      },
      newId: () => `id-${++seq}`,
      settings: {
        maxEmailBytes: 1048576,
        holdMatchWindowHours: 72,
        templatePromotionMatches: 3,
        templateDemotionFailures: 2,
      },
    } as unknown as PipelineDeps;
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const ref = `FT26330ABC12${n}`;
      const out = await processInbound(
        {
          toAddress: "u-tok123@in.example.test",
          raw: await buildMail({
            messageId: `m${n}@bank.test`,
            body: DEBIT_BODY.replace("FT26330ABC123", ref),
          }),
        },
        deps,
        NOW,
      );
      if (out.state === "unknown_address") throw new Error("unknown address");
      await handleTemplateReadResult(
        deps,
        {
          id: `e${n}`,
          type: "ai.template_read_result",
          occurredAt: NOW.toISOString(),
          userId: "user-1",
          schemaVersion: 1,
          payload: {
            receiptId: out.receiptId,
            confidence: 0.9,
            fields: {
              amountVnd: 150000,
              direction: "out",
              currency: "VND",
              reference: ref,
              accountTail: "1234",
              memo: "MW-C1W1-FOOD-01",
              occurredAt: "2026-11-26T10:15:30+07:00",
            },
          },
        } as EventEnvelope,
        NOW,
      );
      ids.push(out.receiptId);
    }
    const results = await Promise.all(
      ids.map((id) => confirmTemplateRead(deps, "user-1", id, NOW)),
    );
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    const recs = await Promise.all(ids.map((id) => store.findById(id)));
    const tplIds = new Set(recs.map((r) => r?.templateId));
    expect(tplIds.size).toBe(1);
    const rec = recs[0];
    const tpl = await templates.find("user-1", rec?.senderKey ?? "", rec?.fingerprint ?? "");
    expect(tpl?.id).toBe(rec?.templateId);
  });
});
