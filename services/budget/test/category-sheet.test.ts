import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import { CategoryWriteResponseSchema, type EventEnvelope } from "@my-wife/contracts";
import { createApp } from "../src/index";
import { createOnboardingHandler, MemorySampleBudgetStore } from "../src/onboarding";
import { applyCategoryWrite, type CategoryWriteOutcome } from "../src/category-sheet";

const config = loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" });
const NOW = new Date("2026-03-05T10:00:00Z");
const headers = { "x-user-id": "u1" };

async function onboarded(
  tweak?: (r: NonNullable<Awaited<ReturnType<MemorySampleBudgetStore["find"]>>>) => void,
) {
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
  tweak?.(record);
  return { store, record };
}

const ctx = { roundingVnd: 1000, newId: () => "new-cat", newName: "New category" };
const applied = (o: CategoryWriteOutcome) => {
  if (o.status !== "applied") throw new Error(`expected applied, got ${JSON.stringify(o)}`);
  return o;
};
const total = (cats: { cycleLimitVnd: number }[]) => cats.reduce((a, c) => a + c.cycleLimitVnd, 0);

describe("set: editable fields in a draft", () => {
  const rows: [string, string, unknown, (c: Record<string, unknown>) => unknown][] = [
    ["code", "shortCode", "zz9", (c) => c.shortCode],
    ["priority", "priority", "want", (c) => c.priority],
    ["kind", "kind", "fixed", (c) => c.kind],
    ["name", "name", "Groceries", (c) => c.name],
  ];
  it.each(rows)("%s is stored", async (_n, field, value, read) => {
    const { record } = await onboarded();
    const id = record.categories[1]!.id;
    const o = applied(
      applyCategoryWrite(
        record,
        { action: "set", entityId: id, field, value: value as string },
        ctx,
      ),
    );
    const cat = o.categories.find((c) => c.id === id)! as unknown as Record<string, unknown>;
    expect(read(cat)).toBe(field === "shortCode" ? "ZZ9" : value);
    expect(o.capped).toBe(false);
  });

  it("managing account is stored when it exists, refused when it does not", async () => {
    const { record } = await onboarded();
    const id = record.categories[0]!.id;
    const other = record.accounts[record.accounts.length - 1]!.id;
    const o = applied(
      applyCategoryWrite(
        record,
        { action: "set", entityId: id, field: "bankAccountId", value: other },
        ctx,
      ),
    );
    expect(o.categories.find((c) => c.id === id)!.bankAccountId).toBe(other);
    expect(
      applyCategoryWrite(
        record,
        { action: "set", entityId: id, field: "bankAccountId", value: "nope" },
        ctx,
      ),
    ).toMatchObject({ status: "rejected", reason: "validation_failed" });
  });

  const invalid: [string, string, unknown][] = [
    ["code with a symbol", "shortCode", "A-1"],
    ["code too long", "shortCode", "ABCDE"],
    ["unknown priority", "priority", "urgent"],
    ["unknown kind", "kind", "sometimes"],
    ["blank name", "name", "  "],
    ["fraction amount", "cycleLimitVnd", 10.5],
    ["negative amount", "cycleLimitVnd", -1],
    ["unknown field", "countsTowardSurplus", true],
  ];
  it.each(invalid)("rejects %s", async (_n, field, value) => {
    const { record } = await onboarded();
    const before = JSON.stringify(record);
    const o = applyCategoryWrite(
      record,
      { action: "set", entityId: record.categories[0]!.id, field, value: value as string },
      ctx,
    );
    expect(o.status).toBe("rejected");
    expect(JSON.stringify(record)).toBe(before);
  });

  it("recomputes the want order when a priority becomes want", async () => {
    const { record } = await onboarded();
    const target = record.categories.find((c) => c.priority !== "want")!;
    const o = applied(
      applyCategoryWrite(
        record,
        { action: "set", entityId: target.id, field: "priority", value: "want" },
        ctx,
      ),
    );
    const wants = o.categories.filter((c) => c.priority === "want");
    const orders = wants.map((c) => c.wantOrder!).sort((a, b) => a - b);
    expect(orders).toEqual(orders.map((_, i) => i));
    expect(wants.find((c) => c.id === target.id)!.wantOrder).toBe(wants.length - 1);
    expect(orders).toEqual(orders.map((_, i) => i));
    expect(
      o.categories.filter((c) => c.priority !== "want").every((c) => c.wantOrder === null),
    ).toBe(true);
  });
});

describe("set: a running cycle", () => {
  const fields: [string, unknown][] = [
    ["shortCode", "ZZ"],
    ["priority", "want"],
    ["kind", "fixed"],
    ["bankAccountId", "X"],
    ["cycleLimitVnd", 1],
  ];
  it.each(fields)("%s is locked with the next-cycle offer", async (field, value) => {
    const { record } = await onboarded((r) => {
      r.cycle.state = "running";
    });
    const before = JSON.stringify(record);
    const o = applyCategoryWrite(
      record,
      { action: "set", entityId: record.categories[0]!.id, field, value: value as string },
      ctx,
    );
    expect(o).toEqual({ status: "rejected", reason: "locked_cell", offer: "next_cycle" });
    expect(JSON.stringify(record)).toBe(before);
  });
  it.each(["add", "delete", "spreadRemaining"] as const)("%s is locked", async (action) => {
    const { record } = await onboarded((r) => {
      r.cycle.state = "running";
    });
    const req =
      action === "delete"
        ? ({ action, entityId: record.categories[0]!.id } as const)
        : ({ action } as const);
    expect(applyCategoryWrite(record, req, ctx)).toEqual({
      status: "rejected",
      reason: "locked_cell",
      offer: "next_cycle",
    });
  });
  it("the name stays editable, as in the cells route", async () => {
    const { record } = await onboarded((r) => {
      r.cycle.state = "running";
    });
    applied(
      applyCategoryWrite(
        record,
        { action: "set", entityId: record.categories[0]!.id, field: "name", value: "Rent" },
        ctx,
      ),
    );
  });
  it("a closed cycle is past", async () => {
    const { record } = await onboarded((r) => {
      r.cycle.state = "closed";
    });
    expect(applyCategoryWrite(record, { action: "add" }, ctx)).toEqual({
      status: "rejected",
      reason: "past_week",
    });
  });
});

describe("set: amount cap by the room left in the total", () => {
  // name, room before (total - others), requested, expected stored
  const rows: [string, number, number, number, boolean][] = [
    ["inside the room", 500_000, 400_000, 400_000, false],
    ["exactly the room", 500_000, 500_000, 500_000, false],
    ["above the room", 500_000, 500_001, 500_000, true],
    ["far above", 0, 9_000_000, 0, true],
    ["lowering", 500_000, 0, 0, false],
  ];
  it.each(rows)("%s", async (_n, room, requested, stored, capped) => {
    const { record } = await onboarded();
    const cats = record.categories;
    const target = cats[0]!;
    const others = total(cats) - target.cycleLimitVnd;
    record.plan = { ...record.plan!, totalVnd: others + room };
    const o = applied(
      applyCategoryWrite(
        record,
        { action: "set", entityId: target.id, field: "cycleLimitVnd", value: requested },
        ctx,
      ),
    );
    expect(o).toMatchObject({ stored, capped, requested });
    expect(o.categories.find((c) => c.id === target.id)!.cycleLimitVnd).toBe(stored);
    expect(total(o.categories)).toBeLessThanOrEqual(record.plan.totalVnd);
  });
});

describe("add, delete and spread", () => {
  it("add appends an open row: want, variable, no code, 0 VND, no account", async () => {
    const { record } = await onboarded();
    const n = record.categories.length;
    const o = applied(applyCategoryWrite(record, { action: "add" }, ctx));
    expect(o.categories).toHaveLength(n + 1);
    expect(o.categories.at(-1)).toMatchObject({
      id: "new-cat",
      name: "New category",
      priority: "want",
      kind: "variable",
      shortCode: "",
      cycleLimitVnd: 0,
    });
    expect(o.stored).toBe("new-cat");
  });

  it("delete removes the row; an unknown or used category is refused", async () => {
    const { record } = await onboarded();
    const id = record.categories[2]!.id;
    const o = applied(applyCategoryWrite(record, { action: "delete", entityId: id }, ctx));
    expect(o.categories.some((c) => c.id === id)).toBe(false);
    expect(applyCategoryWrite(record, { action: "delete", entityId: "nope" }, ctx)).toEqual({
      status: "not_found",
    });
    record.plannedItems.push({ ...record.plannedItems[0]!, categoryId: id });
    expect(applyCategoryWrite(record, { action: "delete", entityId: id }, ctx)).toEqual({
      status: "error",
      code: "budget.category_in_use",
    });
  });

  // total, existing amounts, rounding, expected added amounts
  const spread: [string, number, number[], number, number[]][] = [
    ["even, exact", 1_000_000, [0, 0, 0, 0], 1000, [250_000, 250_000, 250_000, 250_000]],
    ["remainder goes last", 1_000_000, [0, 0, 0], 1000, [333_000, 333_000, 334_000]],
    ["only what is left", 1_000_000, [400_000, 100_000], 1000, [250_000, 250_000]],
    ["nothing left", 500_000, [300_000, 200_000], 1000, [0, 0]],
    ["over the total adds nothing", 400_000, [300_000, 200_000], 1000, [0, 0]],
    ["no rounding", 10, [0, 0, 0], 1, [3, 3, 4]],
  ];
  it.each(spread)("spread %s", async (_n, totalVnd, amounts, rounding, added) => {
    const { record } = await onboarded();
    record.categories = record.categories.slice(0, amounts.length);
    record.categories.forEach((c, i) => (c.cycleLimitVnd = amounts[i]!));
    record.plan = { ...record.plan!, totalVnd };
    const o = applied(
      applyCategoryWrite(record, { action: "spreadRemaining" }, { ...ctx, roundingVnd: rounding }),
    );
    expect(o.categories.map((c, i) => c.cycleLimitVnd - amounts[i]!)).toEqual(added);
    const left = Math.max(0, totalVnd - amounts.reduce((a, b) => a + b, 0));
    expect(o.stored).toBe(left);
    expect(total(o.categories)).toBe(amounts.reduce((a, b) => a + b, 0) + left);
  });

  it("spread without categories is an error", async () => {
    const { record } = await onboarded();
    record.categories = [];
    expect(applyCategoryWrite(record, { action: "spreadRemaining" }, ctx)).toEqual({
      status: "error",
      code: "budget.no_categories",
    });
  });
});

describe("POST /budget/sheet/categories", () => {
  const post = (app: Awaited<ReturnType<typeof createApp>>, body: unknown) =>
    app.inject({
      method: "POST",
      url: "/budget/sheet/categories",
      headers,
      payload: body as object,
    });

  it("caps, says so, audits and returns the rows; checks see the change", async () => {
    const { store, record } = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    const id = record.categories[0]!.id;
    const room =
      record.plan!.totalVnd - (total(record.categories) - record.categories[0]!.cycleLimitVnd);
    const res = await post(app, {
      action: "set",
      entityId: id,
      field: "cycleLimitVnd",
      value: room + 5000,
    });
    expect(res.statusCode).toBe(200);
    const body = CategoryWriteResponseSchema.parse(res.json());
    expect(body.ok && body.data).toMatchObject({
      stored: room,
      capped: true,
      requested: room + 5000,
    });
    expect(body.ok && body.data.rows).toHaveLength(record.categories.length);
    const after = (await store.find("u1"))!;
    expect(after.categories[0]!.cycleLimitVnd).toBe(room);
    expect(after.audit.at(-1)).toMatchObject({ userId: "u1", detail: { entityId: id } });
    const checks = await app.inject({ method: "GET", url: "/budget/plan/checks", headers });
    expect(
      checks
        .json()
        .data.problems.some((p: { code: string }) => p.code === "categories_sum_mismatch"),
    ).toBe(false);
  });

  it("add then delete change the plan and the checks are re-run", async () => {
    const { store } = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    const added = await post(app, { action: "add" });
    expect(added.statusCode).toBe(200);
    const newId = added.json().data.stored as string;
    const checks = await app.inject({ method: "GET", url: "/budget/plan/checks", headers });
    const codes = checks.json().data.problems.map((p: { code: string }) => p.code);
    expect(codes).toContain("category_without_account");
    const del = await post(app, { action: "delete", entityId: newId });
    expect(del.statusCode).toBe(200);
    const again = await app.inject({ method: "GET", url: "/budget/plan/checks", headers });
    expect(again.json().data.problems.map((p: { code: string }) => p.code)).not.toContain(
      "category_without_account",
    );
    const audits = (await store.find("u1"))!.audit.filter(
      (a) => a.action === "category_plan_edited",
    );
    expect(audits).toHaveLength(2);
  });

  it.each<[string, string, string]>([
    ["the user's locale vi", "?locale=vi", "Hạng mục mới"],
    ["the user's locale en", "?locale=en", "New category"],
    ["the server language without one", "", "New category"],
    ["the server language for an unknown one", "?locale=fr", "New category"],
  ])("names an added category in %s", async (_n, query, name) => {
    const { store } = await onboarded();
    const english = { ...config, uiLanguage: "en" as const };
    const app = await createApp(english, { store, now: () => NOW });
    const res = await app.inject({
      method: "POST",
      url: `/budget/sheet/categories${query}`,
      headers,
      payload: { action: "add" },
    });
    expect(res.statusCode).toBe(200);
    const id = res.json().data.stored as string;
    expect((await store.find("u1"))!.categories.find((c) => c.id === id)!.name).toBe(name);
  });

  it("spread splits the remaining total and the sum then matches", async () => {
    const { store, record } = await onboarded((r) => {
      r.categories[0]!.cycleLimitVnd = 0;
    });
    const app = await createApp(config, { store, now: () => NOW });
    const res = await post(app, { action: "spreadRemaining" });
    expect(res.statusCode).toBe(200);
    const after = (await store.find("u1"))!;
    expect(total(after.categories)).toBe(record.plan!.totalVnd);
  });

  it("running cycle: 409 locked_cell with the offer, nothing stored", async () => {
    const { store, record } = await onboarded((r) => {
      r.cycle.state = "running";
    });
    const before = JSON.stringify(record);
    const app = await createApp(config, { store, now: () => NOW });
    const res = await post(app, {
      action: "set",
      entityId: record.categories[0]!.id,
      field: "priority",
      value: "want",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "budget.locked_cell",
      details: { reason: "locked_cell", offer: "next_cycle" },
    });
    expect(JSON.stringify(await store.find("u1"))).toBe(before);
  });

  it("401 without user, 400 on a bad body, 404 without a cycle or category", async () => {
    const { store } = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    expect(
      (await app.inject({ method: "POST", url: "/budget/sheet/categories", payload: {} }))
        .statusCode,
    ).toBe(401);
    expect((await post(app, { action: "nope" })).statusCode).toBe(400);
    expect((await post(app, { action: "delete", entityId: "nope" })).statusCode).toBe(404);
    const empty = await createApp(config);
    expect((await post(empty, { action: "add" })).statusCode).toBe(404);
  });

  it("a bad value is a 400 validation_failed", async () => {
    const { store, record } = await onboarded();
    const app = await createApp(config, { store, now: () => NOW });
    const res = await post(app, {
      action: "set",
      entityId: record.categories[0]!.id,
      field: "shortCode",
      value: "A-1",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("budget.validation_failed");
  });
});
