import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { DebtsView, type DebtsViewProps } from "../components/debts-view";
import DebtsPage from "../app/debts/page";
import { NAV_ITEMS } from "../lib/nav";
import {
  closeDebt,
  createDebt,
  debtErrorKey,
  dueAtForDate,
  loadDebts,
  remainingVnd,
} from "../lib/debts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const debt = (over: Record<string, unknown>) => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "receivable",
  person: "Minh",
  amountVnd: 500_000,
  settledVnd: 200_000,
  dueAt: "2026-12-05T05:00:00.000Z",
  state: "partially_settled",
  fundingCategoryId: null,
  ...over,
});
const minh = debt({});
const lan = debt({
  id: "22222222-2222-4222-8222-222222222222",
  kind: "payable",
  person: "Lan",
  amountVnd: 200_000,
  settledVnd: 0,
  dueAt: "2026-11-30T05:00:00.000Z",
  state: "open",
});
const closed = debt({
  id: "33333333-3333-4333-8333-333333333333",
  person: "Hoa",
  amountVnd: 100_000,
  settledVnd: 40_000,
  dueAt: null,
  state: "written_off",
});

const props = (over: Partial<DebtsViewProps> = {}): DebtsViewProps => ({
  locale: "en",
  status: "ready",
  debts: [minh, lan] as never,
  timeZone: "Asia/Ho_Chi_Minh",
  formOpen: false,
  kind: "receivable",
  person: "",
  amount: "",
  dueDay: "",
  busyId: null,
  formErrorKey: null,
  rowError: null,
  onRetry: () => {},
  onToggleForm: () => {},
  onKind: () => {},
  onPerson: () => {},
  onAmount: () => {},
  onDueDay: () => {},
  onSave: () => {},
  onClose: () => {},
  ...over,
});
const render = (over: Partial<DebtsViewProps> = {}) =>
  renderToStaticMarkup(createElement(DebtsView, props(over)));
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/&amp;/g, "&");

describe("debts tab rows (acceptance 1)", () => {
  it("lists a receivable and a payable with due dates, in service order", () => {
    const t = text(render());
    expect(t).toContain("Debts with friends");
    expect(t).toContain(
      "Receivable Minh borrowed from you 500.000 ₫ Paid back 200.000 ₫ · due 05/12 Partly paid Left: 300.000 ₫ Write off",
    );
    expect(t).toContain(
      "Payable You borrowed from Lan 200.000 ₫ due 30/11 Open Left: 200.000 ₫ Mark as paid",
    );
    expect(t.indexOf("Minh")).toBeLessThan(t.indexOf("Lan"));
  });

  it("keeps a closed debt with its state, 0 ₫ and no action", () => {
    const html = render({ debts: [closed] as never });
    const t = text(html);
    expect(t).toContain("Written off");
    // The artboard shows a bare "0 ₫" on a closed debt, without "Left:".
    expect(t).toContain("Written off 0 ₫");
    expect(t).not.toContain("Left: 0 ₫");
    expect(t).toContain("no due date");
    expect(t).not.toContain("Write off Hoa");
    expect(html).not.toContain("Write off</button>");
  });

  it("bounds the list with its own scroll area and the help line", () => {
    const html = render();
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Debt list, scroll to see more"');
    expect(html).toContain("320px");
    expect(text(html)).toContain(en["budget.debts.help"]);
  });

  it("renders Vietnamese", () => {
    const t = text(render({ locale: "vi" }));
    expect(t).toContain(vi["budget.debts.title"]);
    expect(t).toContain("Minh mượn anh 500.000 ₫");
  });

  it("computes the amount left", () => {
    expect(remainingVnd(minh as never)).toBe(300_000);
    expect(remainingVnd(closed as never)).toBe(0);
    expect(remainingVnd({ ...lan, state: "settled" } as never)).toBe(0);
  });
});

describe("add debt form", () => {
  it("is closed by default with an Add debt button", () => {
    const html = render();
    expect(html).toMatch(/aria-expanded="false"[^>]*>Add debt</);
    expect(html).not.toContain("Save debt");
  });

  it("opens with the kind chips, fields and a disabled Save debt", () => {
    const html = render({ formOpen: true });
    expect(html).toMatch(/aria-expanded="true"[^>]*>Close</);
    expect(html).toContain('aria-label="Debt type"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Lent to a friend</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Borrowed from a friend</);
    expect(html).toContain('placeholder="Friend&#x27;s name"');
    expect(html).toContain('placeholder="Example: 300000"');
    expect(html).toContain('type="date"');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Save debt</);
  });

  it("enables Save debt with a person and an amount above 0", () => {
    const html = render({ formOpen: true, person: "Nam", amount: "300000" });
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Save debt</);
    expect(render({ formOpen: true, person: "Nam", amount: "0" })).toMatch(
      /<button[^>]*disabled[^>]*>Save debt</,
    );
  });

  it("shows a refused save above Save debt and busy state", () => {
    const html = render({
      formOpen: true,
      person: "Nam",
      amount: "5",
      formErrorKey: "budget.debts.error.invalid_debt",
      busyId: "save",
    });
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(en["budget.debts.error.invalid_debt"]);
    expect(html).toMatch(/aria-busy="true"/);
  });

  it("shows a refused close under its row", () => {
    const html = render({ rowError: { id: minh.id, key: "budget.debts.error.debt_closed" } });
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(en["budget.debts.error.debt_closed"]);
  });
});

describe("states", () => {
  it("renders loading, error with retry and the empty line", () => {
    expect(render({ status: "loading" })).toContain("mw-skeleton");
    const err = render({ status: "error" });
    expect(err).toContain(en["budget.debts.error"]);
    expect(err).toContain(en["budget.debts.retry"]);
    const empty = render({ debts: [] });
    expect(text(empty)).toContain("No debts yet.");
    expect(text(empty)).toContain("Add debt");
  });
});

describe("loadDebts", () => {
  it("returns every state, an empty list as ready, and error", async () => {
    const ok = await loadDebts(async () =>
      json(200, { ok: true, data: { debts: [minh, closed] } }),
    );
    expect(ok.status === "ready" && ok.debts).toHaveLength(2);
    expect(await loadDebts(async () => json(200, { ok: true, data: { debts: [] } }))).toEqual({
      status: "ready",
      debts: [],
    });
    expect(await loadDebts(async () => json(500, {}))).toEqual({ status: "error" });
    expect(
      await loadDebts(async () => {
        throw new Error("x");
      }),
    ).toEqual({ status: "error" });
  });
});

describe("dueAtForDate", () => {
  it("is 23:59:59 of the day in the time zone", () => {
    expect(dueAtForDate("2026-12-05", "Asia/Ho_Chi_Minh")).toBe("2026-12-05T16:59:59.000Z");
    expect(dueAtForDate("2026-12-05", "UTC")).toBe("2026-12-05T23:59:59.000Z");
    expect(dueAtForDate("2026-12-05", "America/New_York")).toBe("2026-12-06T04:59:59.000Z");
  });
  it("is null without a date", () => {
    expect(dueAtForDate("", "UTC")).toBeNull();
  });
});

describe("createDebt and closeDebt", () => {
  it("posts the request body of the contract and reports success", async () => {
    const fetcher = vitest.fn(async (_url: string, _init?: RequestInit) =>
      json(201, { ok: true, data: minh }),
    );
    const res = await createDebt(
      {
        kind: "payable",
        person: "  Nam ",
        amount: "300000",
        dueDay: "2026-12-05",
        timeZone: "UTC",
      },
      fetcher,
    );
    expect(res).toEqual({ ok: true });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("/api/budget/debts");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      kind: "payable",
      person: "Nam",
      amountVnd: 300000,
      dueAt: "2026-12-05T23:59:59.000Z",
      fundingCategoryId: null,
    });
  });

  it("maps a refusal to its error key", async () => {
    const res = await createDebt(
      { kind: "payable", person: "Nam", amount: "5", dueDay: "", timeZone: "UTC" },
      async () => json(404, { ok: false, error: { code: "budget.cycle_not_found", message: "x" } }),
    );
    expect(res).toEqual({ ok: false, errorKey: "budget.debts.error.cycle_not_found" });
  });

  it("closes a receivable with write-off and a payable with paid", async () => {
    const calls: string[] = [];
    const fetcher = async (url: string) => {
      calls.push(url);
      return json(200, { ok: true, data: minh });
    };
    expect(await closeDebt(minh as never, fetcher)).toEqual({ ok: true });
    expect(await closeDebt(lan as never, fetcher)).toEqual({ ok: true });
    expect(calls).toEqual([
      `/api/budget/debts/${minh.id}/write-off`,
      `/api/budget/debts/${lan.id}/paid`,
    ]);
  });

  it("falls back to a generic message", async () => {
    expect(
      await closeDebt(minh as never, async () => {
        throw new Error("x");
      }),
    ).toEqual({ ok: false, errorKey: "budget.debts.error.generic" });
    expect(debtErrorKey("something.else")).toBe("budget.debts.error.generic");
  });

  it("has an error text for every refusal code in both locales", () => {
    for (const code of [
      "invalid_debt",
      "cycle_not_found",
      "debt_not_found",
      "debt_closed",
      "debt_wrong_kind",
      "debt_no_category",
      "cycle_not_running",
      "generic",
    ]) {
      expect(en).toHaveProperty([`budget.debts.error.${code}`]);
      expect(vi).toHaveProperty([`budget.debts.error.${code}`]);
    }
  });
});

describe("one place to edit", () => {
  it("has locale keys in both languages", () => {
    for (const k of Object.keys(en).filter((key) => key.startsWith("budget.debts."))) {
      expect(vi).toHaveProperty([k]);
    }
  });

  it("drops the sub-navigation item and redirects the old page", () => {
    expect(NAV_ITEMS.some((i) => i.href === "/debts")).toBe(false);
    expect(() => DebtsPage()).toThrowError(
      expect.objectContaining({ digest: expect.stringContaining("/budget?tab=debts") }),
    );
  });
});
