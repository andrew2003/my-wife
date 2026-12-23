import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BudgetUnusualView, type BudgetUnusualViewProps } from "../components/budget-unusual-view";
import type { Overview } from "../lib/budget-overview";
import {
  answerBalanceGap,
  answerCategory,
  confirmTemplate,
  loadUnusual,
  outcomeText,
  runCommand,
  unusualRows,
  type UnusualRow,
} from "../lib/budget-unusual";
import { translate } from "../lib/i18n";
import en from "../locales/en.json";
import vi from "../locales/vi.json";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ZONE = "Asia/Ho_Chi_Minh";
const NOW = new Date("2026-11-28T02:35:00.000Z");

const cat = (id: string, name: string) => ({ category: { id, name } });
const base = {
  categories: [cat("au", "Food"), cat("dl", "Transport"), cat("xx", "Rent"), cat("yy", "Fun")],
  bankAccounts: [{ id: "a1", name: "Spending account" }],
  anomalies: [
    {
      id: "an-unknown",
      kind: "unknown_receipt",
      subjectRef: "receipt:r1",
      expense: {
        amountVnd: 40_000,
        occurredAt: "2026-11-28T01:02:00.000Z",
        memo: "x",
        offeredCategoryIds: ["au", "dl", "gone", "xx"],
      },
    },
    {
      id: "an-template",
      kind: "needs_confirmation",
      subjectRef: "receipt:r2",
      receipt: {
        receiptId: "r2",
        reason: "new_layout",
        direction: "out",
        amountVnd: 120_000,
        occurredAt: "2026-11-26T08:02:00.000Z",
        memo: "Coffee with a friend",
        shortCode: "AN",
      },
    },
    {
      id: "an-gap",
      kind: "missing_receipt",
      subjectRef: "bank:a1",
      missingReceipt: {
        bankAccountId: "a1",
        gapVnd: 25_000,
        takenAt: "2026-11-28T01:00:00.000Z",
        suggestedCategoryId: "au",
      },
    },
  ],
} as unknown as Pick<Overview, "categories" | "bankAccounts" | "anomalies">;

const rows = (anomalies = base.anomalies) => unusualRows({ ...base, anomalies }, ZONE, NOW);

describe("unusualRows", () => {
  it("keeps the order of the service and shapes the three drawn kinds", () => {
    const list = rows();
    expect(list.map((r) => [r.id, r.variant, r.amount])).toEqual([
      ["an-unknown", "unknown", "−40.000 ₫"],
      ["an-template", "template", "−120.000 ₫"],
      ["an-gap", "balance", "−25.000 ₫"],
    ]);
  });

  it("offers one button per offered category the overview knows, and none when empty", () => {
    const [unknown] = rows();
    expect(unknown!.actions.map((a) => a.label.params?.category)).toEqual([
      "Food",
      "Transport",
      "Rent",
    ]);
    expect(unknown!.actions.every((a) => !a.primary)).toBe(true);
    const none = rows([
      {
        ...base.anomalies[0]!,
        expense: { ...base.anomalies[0]!.expense!, offeredCategoryIds: [] },
      },
    ]);
    expect(none[0]!.actions).toEqual([]);
  });

  it("titles the unknown expense with the time and the day word", () => {
    const [unknown] = rows();
    expect(unknown!.title.key).toBe("budget.unusual.title.unknown_today");
    expect(unknown!.title.params).toEqual({ time: "08:02" });
    const old = rows([
      {
        ...base.anomalies[0]!,
        expense: { ...base.anomalies[0]!.expense!, occurredAt: "2026-11-26T03:00:00.000Z" },
      },
    ]);
    expect(old[0]!.title.key).toBe("budget.unusual.title.unknown_day");
    expect(old[0]!.title.params).toEqual({ time: "10:00", date: "26/11" });
  });

  it("reads the template with and without a code, and offers Correct and Wrong", () => {
    const [, template] = rows();
    expect(template!.sub?.key).toBe("budget.unusual.sub.template");
    expect(template!.sub?.params).toMatchObject({
      memo: "Coffee with a friend",
      time: "15:02",
      date: "26/11",
      code: "AN",
    });
    expect(template!.actions.map((a) => [a.command, a.primary])).toEqual([
      [{ kind: "confirm", receiptId: "r2", accept: true }, true],
      [{ kind: "confirm", receiptId: "r2", accept: false }, false],
    ]);
    const noCode = rows([
      { ...base.anomalies[1]!, receipt: { ...base.anomalies[1]!.receipt!, shortCode: null } },
    ]);
    expect(noCode[0]!.sub?.key).toBe("budget.unusual.sub.template_no_code");
  });

  it("names the account of the balance mismatch and offers the suggested category and Bank fee", () => {
    const [, , gap] = rows();
    expect(gap!.title.params).toEqual({ account: "spending account" });
    expect(gap!.actions.map((a) => [a.command, a.primary])).toEqual([
      [{ kind: "gap_category", categoryId: "au", expectedGapVnd: 25_000 }, true],
      [{ kind: "bank_fee", expectedGapVnd: 25_000 }, false],
    ]);
    const none = rows([
      {
        ...base.anomalies[2]!,
        missingReceipt: { ...base.anomalies[2]!.missingReceipt!, suggestedCategoryId: null },
      },
    ]);
    expect(none[0]!.actions.map((a) => a.command)).toEqual([
      { kind: "bank_fee", expectedGapVnd: 25_000 },
    ]);
  });

  it("shows other kinds with their kind label only and no buttons", () => {
    const [row] = rows([{ id: "o", kind: "receipt_failed", subjectRef: "receipt:r9" }]);
    expect(row).toMatchObject({ variant: "other", amount: null, actions: [], sub: null });
    expect(row!.kindKey).toBe("budget.unusual.kind.receipt_failed");
  });
});

describe("outcomeText", () => {
  const find = (id: string): UnusualRow => rows().find((r) => r.id === id)!;
  it("names the category or the answer", () => {
    expect(outcomeText({ kind: "category", categoryId: "au" }, base)).toEqual({
      key: "budget.unusual.outcome.assigned",
      params: { category: "Food" },
    });
    expect(
      outcomeText({ kind: "gap_category", categoryId: "au", expectedGapVnd: 25_000 }, base).key,
    ).toBe("budget.unusual.outcome.gap_assigned");
    expect(outcomeText({ kind: "bank_fee", expectedGapVnd: 25_000 }, base).key).toBe(
      "budget.unusual.outcome.bank_fee",
    );
    expect(outcomeText({ kind: "confirm", receiptId: "r", accept: true }, base).key).toBe(
      "budget.unusual.outcome.confirmed",
    );
    expect(outcomeText({ kind: "confirm", receiptId: "r", accept: false }, base).key).toBe(
      "budget.unusual.outcome.rejected",
    );
    expect(find("an-gap").id).toBe("an-gap");
  });
});

describe("routes", () => {
  it("posts each answer to its route with the contract body", async () => {
    const calls: [string, unknown][] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push([url, JSON.parse(String(init?.body))]);
      if (url.includes("confirm-template"))
        return json(200, { ok: true, data: { state: "parsed" } });
      if (url.includes("balance-gap"))
        return json(200, {
          ok: true,
          data: { anomalyId: "g", categoryId: "au", transactionId: "t", amountVnd: 25000 },
        });
      return json(200, {
        ok: true,
        data: { anomalyId: "u", categoryId: "au", transactionId: "t" },
      });
    }) as never;
    expect(await answerCategory("u", "au", fetcher)).toEqual({ ok: true });
    expect(await answerBalanceGap("g", { target: "category", categoryId: "au" }, fetcher)).toEqual({
      ok: true,
    });
    expect(await answerBalanceGap("g", { target: "bank_fee" }, fetcher)).toEqual({ ok: true });
    expect(await confirmTemplate("r2", false, fetcher)).toEqual({ ok: true });
    expect(calls).toEqual([
      ["/api/budget/anomalies/u/category", { categoryId: "au" }],
      ["/api/budget/anomalies/g/balance-gap", { target: "category", categoryId: "au" }],
      ["/api/budget/anomalies/g/balance-gap", { target: "bank_fee" }],
      ["/api/ingest/receipts/r2/confirm-template", { receiptId: "r2", accept: false }],
    ]);
  });

  it("sends the listed amount with a gap answer", async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json(409, { ok: false, error: { code: "budget.gap_changed", message: "m" } });
    }) as never;
    await runCommand({ id: "g" }, { kind: "bank_fee", expectedGapVnd: 25_000 }, fetcher);
    await runCommand(
      { id: "g" },
      { kind: "gap_category", categoryId: "au", expectedGapVnd: 25_000 },
      fetcher,
    );
    expect(bodies).toEqual([
      { target: "bank_fee", expectedGapVnd: 25_000 },
      { target: "category", categoryId: "au", expectedGapVnd: 25_000 },
    ]);
  });

  it.each([
    ["budget.category_not_offered", "budget.unusual.error.category_not_offered"],
    ["budget.anomaly_not_found", "budget.unusual.error.anomaly_not_found"],
    ["budget.anomaly_already_answered", "budget.unusual.error.anomaly_already_answered"],
    ["budget.cycle_not_running", "budget.unusual.error.cycle_not_running"],
    ["budget.gap_changed", "budget.unusual.error.gap_changed"],
    ["other.code", "budget.unusual.error.generic"],
  ])("maps the refusal %s", async (code, key) => {
    const fetcher = (async () => json(409, { ok: false, error: { code, message: "m" } })) as never;
    expect(await answerCategory("u", "au", fetcher)).toEqual({ ok: false, errorKey: key });
    expect(await answerBalanceGap("g", { target: "bank_fee" }, fetcher)).toEqual({
      ok: false,
      errorKey: key,
    });
  });

  it("maps a refused confirmation and a network failure", async () => {
    const refuse = (status: number) =>
      (async () => json(status, { ok: false, error: { code: "x", message: "m" } })) as never;
    expect(await confirmTemplate("r", true, refuse(404))).toEqual({
      ok: false,
      errorKey: "budget.unusual.error.receipt_not_found",
    });
    expect(await confirmTemplate("r", true, refuse(409))).toEqual({
      ok: false,
      errorKey: "budget.unusual.error.receipt_not_waiting",
    });
    const down = (async () => {
      throw new Error("net");
    }) as never;
    expect(await confirmTemplate("r", true, down)).toEqual({
      ok: false,
      errorKey: "budget.unusual.error.generic",
    });
    expect(await answerCategory("u", "au", down)).toEqual({
      ok: false,
      errorKey: "budget.unusual.error.generic",
    });
  });
});

describe("loadUnusual", () => {
  const overviewBody = { ok: true, data: { ...base } };
  it("reads the overview and the time zone; a missing cycle is an empty list", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      if (url === "/api/settings")
        return json(200, {
          ok: true,
          data: { values: { "calendar.time_zone": ZONE }, overrides: {} },
        });
      return json(404, { ok: false, error: { code: "budget.cycle_not_found", message: "m" } });
    }) as never;
    const res = await loadUnusual(fetcher);
    expect(res.status).toBe("empty");
    expect(urls.sort()).toEqual(["/api/budget/overview", "/api/settings"]);
  });
  it("reports an error when the overview fails", async () => {
    expect((await loadUnusual((async () => json(500, {})) as never)).status).toBe("error");
    void overviewBody;
  });
});

describe("BudgetUnusualView", () => {
  const view = (props: Partial<BudgetUnusualViewProps> = {}, locale: "en" | "vi" = "en") =>
    renderToStaticMarkup(
      createElement(BudgetUnusualView, {
        locale,
        status: "ready",
        rows: rows(),
        handled: {},
        busyId: null,
        errorKeys: {},
        onRetry: () => {},
        onRun: () => {},
        ...props,
      }),
    );
  const text = (html: string) =>
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/\s+/g, " ");

  it("draws the title, the intro and one bounded focusable list", () => {
    const html = view();
    expect(text(html)).toContain(en["budget.unusual.title"]);
    expect(text(html)).toContain(en["budget.unusual.intro"]);
    expect(html).toContain(`aria-label="${en["budget.unusual.list_label"]}"`);
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("320px");
  });

  it("draws the rows in order with the buttons of the canvas", () => {
    const t = text(view());
    expect(t).toContain("Today's 08:02 expense has no transfer code");
    expect(t).toContain("−40.000 ₫");
    for (const label of ["Food", "Transport", "Correct", "Wrong", "Assign to Food", "Bank fee"])
      expect(t).toContain(label);
    expect(t.indexOf("08:02")).toBeLessThan(t.indexOf("Correct"));
    expect(t.indexOf("Correct")).toBeLessThan(t.indexOf("Bank fee"));
  });

  it("turns a handled row to the ok look: Handled, the outcome line, no buttons", () => {
    const html = view({
      handled: { "an-template": { key: "budget.unusual.outcome.confirmed" } },
    });
    expect(text(html)).toContain(en["budget.unusual.kind.handled"]);
    expect(text(html)).toContain(en["budget.unusual.outcome.confirmed"]);
    expect(text(html)).not.toContain("Wrong");
    expect(html).toContain('data-handled="true"');
  });

  it("shows a refusal on its row", () => {
    const html = view({ errorKeys: { "an-gap": "budget.unusual.error.category_not_offered" } });
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(en["budget.unusual.error.category_not_offered"]);
  });

  it("has loading, empty and error states", () => {
    expect(view({ status: "loading", rows: [] })).toContain(en["budget.unusual.loading"]);
    expect(text(view({ status: "empty", rows: [] }))).toContain(en["budget.unusual.empty"]);
    const err = view({ status: "error", rows: [] });
    expect(text(err)).toContain(en["budget.unusual.error"]);
    expect(text(err)).toContain(en["budget.unusual.retry"]);
  });

  it("reads in Vietnamese", () => {
    const t = text(view({}, "vi"));
    expect(t).toContain(vi["budget.unusual.title"]);
    expect(t).toContain("Đúng rồi");
    expect(t).toContain("Sai");
  });
});

describe("locale keys", () => {
  it("has every budget.unusual key in both languages", () => {
    const keys = (c: Record<string, string>) =>
      Object.keys(c)
        .filter((k) => k.startsWith("budget.unusual."))
        .sort();
    expect(keys(vi)).toEqual(keys(en));
    expect(keys(en).length).toBeGreaterThan(30);
    expect(translate("en", "budget.unusual.title")).toBe("Unusual transactions");
  });
});

describe("canvas wording", () => {
  const t = (l: Record<string, string>, key: string, account = "") =>
    (l[key] ?? "").replace("{account}", account);
  it("reads the balance title as the canvas does in vi and en", () => {
    expect(t(vi, "budget.unusual.title.balance", "tài khoản chi tiêu")).toBe(
      "Số dư tài khoản chi tiêu thấp hơn em tính",
    );
    expect(t(en, "budget.unusual.title.balance", "spending account")).toBe(
      "The spending account balance is lower than I calculated",
    );
  });
  it("uses the canvas English sentences", () => {
    expect(en["budget.unusual.sub.balance"]).toBe(
      "Weekly balance check: one receipt is missing. Tell me which category this amount belongs to.",
    );
    expect(en["budget.unusual.sub.template"]).toContain(
      "Please confirm whether I read it correctly.",
    );
    expect(en["budget.unusual.sub.template_no_code"]).toContain(
      "Please confirm whether I read it correctly.",
    );
  });
});

describe("a refusal in the scroll list", () => {
  type El = { props?: { role?: string; ref?: unknown; children?: unknown } };
  type Ref = (el: unknown) => void;
  const alertRef = (node: unknown): Ref | undefined => {
    if (Array.isArray(node)) return node.map(alertRef).find(Boolean);
    const { role, ref, children } = (node as El | null)?.props ?? {};
    if (role === "alert") return ref as Ref;
    return children ? alertRef(children) : undefined;
  };
  const render = (errorKey: string) =>
    BudgetUnusualView({
      locale: "en",
      status: "ready",
      rows: rows(),
      handled: {},
      busyId: null,
      errorKeys: { "an-gap": errorKey },
      onRetry: () => undefined,
      onRun: () => undefined,
    });

  it.each(["budget.unusual.error.gap_changed", "budget.unusual.error.generic"])(
    "scrolls %s into view when it appears",
    (errorKey) => {
      const calls: unknown[] = [];
      const ref = alertRef(render(errorKey))!;
      ref({ scrollIntoView: (options: unknown) => calls.push(options) });
      ref(null);
      expect(calls).toEqual([{ block: "nearest" }]);
      // The same function on every render, so a later render does not scroll the list again.
      expect(alertRef(render(errorKey))).toBe(ref);
    },
  );
});
