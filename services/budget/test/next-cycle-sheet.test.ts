import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  NextCycleDraftResponseSchema,
  PlanChecksResponseSchema,
  type EventEnvelope,
} from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { nextCycleFirstDay } from "../src/next-cycle";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const headers = { "x-user-id": "u1" };

async function setup(withDraft: boolean) {
  const store = new MemorySampleBudgetStore();
  let n = 0;
  await createOnboardingHandler({
    sampleAccounts: true,
    store,
    locale: "en",
    now: () => NOW,
    newId: () => `id-${++n}`,
    publish: () => undefined,
  })({
    id: "e0",
    type: "onboarding.step_completed",
    occurredAt: NOW.toISOString(),
    userId: "u1",
    schemaVersion: 1,
    payload: { step: "qa_templates", skipped: true },
  } as EventEnvelope);
  const record = (await store.find("u1"))!;
  record.cycle.state = "running";
  if (withDraft) {
    record.nextDraft = {
      cycle: {
        ...record.cycle,
        id: "next-cycle",
        sequence: record.cycle.sequence + 1,
        state: "draft",
        firstDay: nextCycleFirstDay(record.cycle.firstDay, record.cycle.weeks),
      },
      categories: record.categories.map((c) => ({ ...c, id: `n-${c.id}` })),
      plan: structuredClone(record.plan!),
      announced: true,
    };
  }
  const app = await createApp(config, { store, now: () => NOW });
  return { store, record, app };
}

const cellValue = (row: { cells: { field: string; value: unknown }[] }, field: string) =>
  row.cells.find((c) => c.field === field)?.value;

describe("GET /budget/sheet?cycle=next", () => {
  it("returns the draft's dates, length, plan, categories and accounts, editable", async () => {
    const { record, app } = await setup(true);
    const res = await app.inject({
      method: "GET",
      url: "/budget/sheet?cycle=next",
      headers,
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.cycle.id).toBe("next-cycle");
    expect(data.cycle.state).toBe("draft");
    expect(data.cycle.firstDay).toBe(record.nextDraft!.cycle.firstDay);
    expect(data.cycle.weeks).toBe(record.nextDraft!.cycle.weeks);
    expect(data.cycle.totalVnd).toBe(record.plan!.totalVnd);
    expect(data.cycle.weekIndex).toBeNull();
    expect(data.readOnly).toBe(false);
    const cats = data.tabs.categories;
    expect(cats.map((r: { entityId: string }) => r.entityId)).toEqual(
      record.nextDraft!.categories.map((c) => c.id),
    );
    const limit = cats[0].cells.find((c: { field: string }) => c.field === "cycleLimitVnd");
    expect(limit.editable).toBe(true);
    expect(data.tabs.accounts.length).toBe(record.accounts.length);
  });

  it("keeps the current cycle for cycle=current and no selector", async () => {
    const { record, app } = await setup(true);
    for (const url of ["/budget/sheet", "/budget/sheet?cycle=current"]) {
      const res = await app.inject({ method: "GET", url, headers });
      expect(res.json().data.cycle.id).toBe(record.cycle.id);
    }
  });

  it("rejects an unknown selector", async () => {
    const { app } = await setup(true);
    const res = await app.inject({ method: "GET", url: "/budget/sheet?cycle=later", headers });
    expect(res.statusCode).toBe(400);
  });

  it("says no draft exists in a documented state", async () => {
    const { app } = await setup(false);
    const res = await app.inject({ method: "GET", url: "/budget/sheet?cycle=next", headers });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, error: { code: "budget.no_next_draft" } });
  });
});

describe("writes with cycle=next", () => {
  it("edits the draft category amount and leaves the running cycle untouched", async () => {
    const { store, record, app } = await setup(true);
    const draftCat = record.nextDraft!.categories[0]!;
    const currentLimit = record.categories[0]!.cycleLimitVnd;
    const res = await app.inject({
      method: "POST",
      url: "/budget/sheet/categories?cycle=next",
      headers,
      payload: { action: "set", entityId: draftCat.id, field: "cycleLimitVnd", value: 1000 },
    });
    expect(res.statusCode).toBe(200);
    const saved = (await store.find("u1"))!;
    expect(saved.nextDraft!.categories[0]!.cycleLimitVnd).toBe(1000);
    expect(saved.categories[0]!.cycleLimitVnd).toBe(currentLimit);
    expect(
      saved.audit.some(
        (a) => a.action === "category_plan_edited" || a.action === "plan_cell_edited",
      ),
    ).toBe(true);
  });

  it("applies a structural change (add category) from the next cycle only", async () => {
    const { store, record, app } = await setup(true);
    const current = await app.inject({
      method: "POST",
      url: "/budget/sheet/categories",
      headers,
      payload: { action: "add" },
    });
    expect(current.statusCode).toBe(409);
    expect(current.json().error.details.offer).toBe("next_cycle");
    const next = await app.inject({
      method: "POST",
      url: "/budget/sheet/categories?cycle=next",
      headers,
      payload: { action: "add" },
    });
    expect(next.statusCode).toBe(200);
    const saved = (await store.find("u1"))!;
    expect(saved.nextDraft!.categories.length).toBe(record.categories.length + 1);
    expect(saved.categories.length).toBe(record.categories.length);
  });

  it("writes the draft cycle plan", async () => {
    const { store, record, app } = await setup(true);
    const res = await app.inject({
      method: "POST",
      url: "/budget/sheet/cycle?cycle=next",
      headers,
      payload: { field: "totalVnd", value: 5_000_000 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.cycle.id).toBe("next-cycle");
    const saved = (await store.find("u1"))!;
    expect(saved.nextDraft!.plan!.totalVnd).toBe(5_000_000);
    expect(saved.plan!.totalVnd).toBe(record.plan!.totalVnd);
  });

  it("edits a draft cell through /budget/sheet/cells", async () => {
    const { store, record, app } = await setup(true);
    const id = record.nextDraft!.categories[0]!.id;
    const res = await app.inject({
      method: "POST",
      url: "/budget/sheet/cells?cycle=next",
      headers,
      payload: {
        sheet: "budget",
        cellRef: "A1",
        tab: "categories",
        entityId: id,
        field: "name",
        value: "Rent",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("applied");
    const saved = (await store.find("u1"))!;
    expect(saved.nextDraft!.categories[0]!.name).toBe("Rent");
    expect(cellValue({ cells: [] }, "x")).toBeUndefined();
  });

  it("answers the no-draft state on every write", async () => {
    const { app } = await setup(false);
    const calls: [string, object][] = [
      ["/budget/sheet/categories?cycle=next", { action: "add" }],
      ["/budget/sheet/cycle?cycle=next", { field: "totalVnd", value: 1 }],
      [
        "/budget/sheet/cells?cycle=next",
        {
          sheet: "budget",
          cellRef: "A1",
          tab: "categories",
          entityId: "x",
          field: "name",
          value: "a",
        },
      ],
    ];
    for (const [url, payload] of calls) {
      const res = await app.inject({ method: "POST", url, headers, payload });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("budget.no_next_draft");
    }
  });
});

describe("GET /budget/plan/checks?cycle=next", () => {
  const checks = (app: Awaited<ReturnType<typeof setup>>["app"], query = "") =>
    app.inject({ method: "GET", url: `/budget/plan/checks${query}`, headers });

  it("returns the draft's own problems, not those of the current plan", async () => {
    const { record, app } = await setup(true);
    // Accounts are shared by both cycles; their bank mail is confirmed.
    for (const a of record.accounts) a.emailNotificationsConfirmed = true;
    record.nextDraft!.categories[0]!.name = "";
    const next = await checks(app, "?cycle=next");
    expect(next.statusCode).toBe(200);
    expect(PlanChecksResponseSchema.parse(next.json())).toEqual(next.json());
    expect(next.json().data.ok).toBe(false);
    expect(next.json().data.problems).toEqual([
      expect.objectContaining({
        code: "category_name_empty",
        link: { tab: "categories", entityId: record.nextDraft!.categories[0]!.id, field: "name" },
      }),
    ]);
    for (const query of ["", "?cycle=current"]) {
      const current = await checks(app, query);
      expect(PlanChecksResponseSchema.parse(current.json())).toEqual(current.json());
      expect(current.json().data).toEqual({ ok: true, problems: [] });
    }
  });

  it("says no draft exists, and rejects an unknown selector", async () => {
    const { app } = await setup(false);
    const none = await checks(app, "?cycle=next");
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ ok: false, error: { code: "budget.no_next_draft" } });
    expect((await checks(app, "?cycle=later")).statusCode).toBe(400);
  });
});

describe("POST /budget/cycles/next-draft", () => {
  it("creates the draft in the first week and answers the contract schema", async () => {
    const { record, app } = await setup(false);
    const res = await app.inject({ method: "POST", url: "/budget/cycles/next-draft", headers });
    expect(res.statusCode).toBe(200);
    expect(NextCycleDraftResponseSchema.parse(res.json())).toEqual(res.json());
    expect(res.json().data.cycle.sequence).toBe(record.cycle.sequence + 1);
    const read = await app.inject({ method: "GET", url: "/budget/sheet?cycle=next", headers });
    expect(read.statusCode).toBe(200);
  });

  it("answers the refusal in the contract schema", async () => {
    const { record, app } = await setup(false);
    record.cycle.state = "draft";
    const res = await app.inject({ method: "POST", url: "/budget/cycles/next-draft", headers });
    expect(res.statusCode).toBe(409);
    expect(NextCycleDraftResponseSchema.parse(res.json())).toEqual(res.json());
  });
});
