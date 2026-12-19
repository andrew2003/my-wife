import {
  PenaltyPreviewResponseSchema,
  RuleTermsResponseSchema,
  SignContractResponseSchema,
  UpdateRuleTermRequestSchema,
  type RuleTerms,
  type RuleTermsView,
} from "@my-wife/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import {
  BudgetSheetView,
  TextField,
  type BudgetSheetViewProps,
} from "../components/budget-sheet-view";
import {
  RulesPanel,
  SignBox,
  type RulesPanelProps,
  type SignBoxProps,
} from "../components/budget-sheet-rules-view";
import { isLocked, type CategoryLine, type SheetData } from "../lib/budget-sheet";
import {
  loadPreview,
  loadRuleTerms,
  keptRefusal,
  previewMessages,
  ruleRequest,
  signCycle,
  wantRows,
  writeRuleTerm,
} from "../lib/budget-sheet-rules";
import { translate } from "../lib/i18n";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, code: string, details?: unknown) =>
  json(status, { ok: false, error: { code, ...(details ? { details } : {}) } });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const EAT = id(1);
const FUN = id(2);
const HOME = id(3);

const line = (rowId: string, name: string, priority: "want" | "need"): CategoryLine => ({
  id: rowId,
  name,
  shortCode: "XX",
  priority,
  kind: "variable",
  amountVnd: 1,
  accountId: "",
});
const categories = [
  line(HOME, "Housing", "need"),
  line(EAT, "Eating out", "want"),
  line(FUN, "Entertainment", "want"),
];

const terms = (over: Partial<RuleTerms> = {}): RuleTerms => ({
  tiers: [
    { points: 3, amountVnd: 50_000 },
    { points: 6, amountVnd: 100_000 },
  ],
  weeklyCapVnd: 200_000,
  withdrawalExtraPercent: 10,
  cleanStreakDays: 14,
  rewardAmountVnd: 200_000,
  deductionOrder: [FUN, EAT],
  unlock: { kind: "goal", amountVnd: 5_000_000 },
  ...over,
});
const view = (over: Partial<RuleTermsView> = {}): RuleTermsView => ({
  cycle: "next",
  cycleId: id(9),
  signed: false,
  terms: terms(),
  ...over,
});

const panelBase: RulesPanelProps = {
  locale: "en",
  cycle: "next",
  view: view(),
  categories,
  open: true,
  busy: false,
  unlockMode: null,
  revisions: {},
  fieldError: null,
  points: 7,
  preview: {
    tierPoints: 6,
    penaltyVnd: 100_000,
    paidVnd: 100_000,
    carriedVnd: 0,
    firstCategoryId: FUN,
  },
  onToggle: () => {},
  onEditNext: () => {},
  onChange: () => {},
  onUnlockMode: () => {},
  onPoints: () => {},
  onRetryPreview: () => {},
};
const panel = (over: Partial<RulesPanelProps> = {}) =>
  renderToStaticMarkup(createElement(RulesPanel, { ...panelBase, ...over })).replace(
    /&#x27;/g,
    "'",
  );

const signBase: SignBoxProps = {
  locale: "en",
  signed: false,
  problems: 0,
  busy: false,
  refusal: null,
  accounts: [{ id: id(20), name: "Penalty account" }],
  onSign: () => {},
  onAccount: () => {},
};
const sign = (over: Partial<SignBoxProps> = {}) =>
  renderToStaticMarkup(createElement(SignBox, { ...signBase, ...over })).replace(/&#x27;/g, "'");

const count = (html: string, needle: string) => html.split(needle).length - 1;
const controls = (html: string) => html.match(/<(input|button)\b[^>]*>/g) ?? [];

const sheet = (over: Partial<SheetData["cycle"]> = {}): SheetData => ({
  cycle: {
    id: id(9),
    state: "draft",
    firstDay: "2026-12-14",
    lastDay: "2027-01-10",
    weeks: 4,
    weekIndex: null,
    totalVnd: 10_000_000,
    weekSplit: "even",
    weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
    ...over,
  },
  readOnly: false,
  fixedCostsNote: null,
  categories: [],
  accounts: [],
});

describe("signed cycle", () => {
  it("locks every control of the rules tab except the calculator", () => {
    for (const html of [
      panel({ view: view({ signed: true }) }),
      panel({ cycle: "current", view: view({ cycle: "current", signed: true }) }),
    ]) {
      const open = controls(html).filter((c) => !c.includes('disabled=""'));
      expect(open.filter((c) => c.startsWith("<input"))).toHaveLength(1);
      expect(
        open.filter((c) => c.startsWith("<button") && !c.includes('class="bsheet-btn"')),
      ).toEqual([]);
      expect(html).not.toContain(`>${en["budget.sheet.edit"]}</button>`);
      expect(html).not.toContain(`>${en["budget.sheet.lock"]}</button>`);
    }
  });
  it("says why, and offers the next cycle only from this cycle", () => {
    const current = panel({ cycle: "current", view: view({ cycle: "current", signed: true }) });
    expect(current).toContain(en["budget.sheet.locked_status"]);
    expect(current).toContain(en["budget.sheet.edit_next"]);
    const next = panel({ view: view({ signed: true }) });
    expect(next).toContain(en["budget.sheet.rules.status.signed"]);
    expect(next).not.toContain(en["budget.sheet.edit_next"]);
  });
  it("locks the cycle and categories of a signed next cycle too (Q-CC)", () => {
    expect(isLocked(sheet())).toBe(false);
    const signed = sheet({ signedAt: "2026-12-10T01:00:00.000Z" });
    expect(isLocked(signed)).toBe(true);
    const props: BudgetSheetViewProps = {
      locale: "en",
      status: "ready",
      tab: "cycle",
      cycle: "next",
      current: null,
      data: signed,
      problems: [],
      openRows: new Set(),
      revisions: {},
      busy: false,
      note: null,
      errorKey: null,
      onTab: () => {},
      onCycle: () => {},
      onToggleRow: () => {},
      onCycleWrite: () => {},
      onCategoryWrite: () => {},
      onRetry: () => {},
      footer: createElement("p", null, "FOOTER"),
    };
    const html = renderToStaticMarkup(createElement(BudgetSheetView, props)).replace(
      /&#x27;/g,
      "'",
    );
    expect(html).toContain(en["budget.sheet.locked_status"]);
    expect(html).not.toContain(en["budget.sheet.edit_next"]);
    expect(html).toContain("FOOTER");
  });
});

describe("editing the next cycle", () => {
  it("is locked until Edit is pressed", () => {
    const closed = panel({ open: false });
    expect(closed).toContain(en["budget.sheet.rules.status.locked"]);
    expect(closed).toContain('aria-pressed="false"');
    expect(
      controls(closed).filter((c) => c.startsWith("<input") && !c.includes("disabled")),
    ).toEqual([expect.any(String)]);
    const open = panel();
    expect(open).toContain(en["budget.sheet.rules.status.open"]);
    expect(open).toContain(`>${en["budget.sheet.lock"]}</button>`);
  });
  it("draws the explanation, a row per tier and the four fields", () => {
    const html = panel();
    expect(count(html, "<li>")).toBe(6);
    expect(count(html, en["budget.sheet.rules.tier.points"])).toBe(2);
    expect(html).toContain('value="50000"');
    for (const key of ["cap", "extra", "streak", "reward"] as const) {
      expect(html).toContain(en[`budget.sheet.rules.field.${key}`]);
      expect(html).toContain(en[`budget.sheet.rules.hint.${key}`]);
    }
  });
  it("shows the stored unlock condition and the field of the chosen mode", () => {
    expect(panel()).toContain('value="5000000"');
    const date = panel({
      view: view({ terms: terms({ unlock: { kind: "maturity_date", date: "2027-03-31" } }) }),
    });
    expect(date).toContain('type="date"');
    expect(date).toContain('value="2027-03-31"');
    const switched = panel({ unlockMode: "maturity_date" });
    expect(switched).toContain('type="date"');
    expect(switched).not.toContain('value="5000000"');
  });
  it("numbers the Want categories and disables the arrows that would do nothing", () => {
    const html = panel();
    expect(html.indexOf("Entertainment")).toBeLessThan(html.indexOf("Eating out"));
    expect(html).not.toContain("Housing");
    const arrows = controls(html).filter((c) => c.includes("bsheet-move"));
    expect(arrows.map((c) => c.includes('disabled=""'))).toEqual([true, false, false, true]);
  });
  it("shows a refusal under its field", () => {
    const html = panel({
      fieldError: { field: "withdrawalExtraPercent", key: "budget.sheet.rules.error.invalid" },
    });
    expect(html).toContain(en["budget.sheet.rules.error.invalid"]);
    expect(count(html, 'role="alert"')).toBe(1);
  });
});

describe("the calculator", () => {
  const say = (messages: ReturnType<typeof previewMessages>, locale: "en" | "vi" = "en") =>
    messages.map((m) => translate(locale, m.key, m.params)).join("");
  const base = { tierPoints: 6, penaltyVnd: 100_000, paidVnd: 100_000, carriedVnd: 0 };

  it("words the three results as the artboard does", () => {
    expect(say(previewMessages({ ...base, firstCategoryId: FUN }, 7, 200_000, "Fun"))).toBe(
      "7 fault points: tier reached at 6 points, penalty 100.000 ₫. Under the cap, so you pay the full 100.000 ₫. Deducted from the category Fun first.",
    );
    expect(
      say(
        previewMessages(
          { ...base, paidVnd: 60_000, carriedVnd: 40_000, firstCategoryId: null },
          7,
          60_000,
          null,
        ),
      ),
    ).toBe(
      "7 fault points: tier reached at 6 points, penalty 100.000 ₫. The weekly cap is 60.000 ₫ so this week you pay 60.000 ₫, and 40.000 ₫ carries over to the next week.",
    );
    const none = { tierPoints: null, penaltyVnd: 0, paidVnd: 0, carriedVnd: 0 };
    expect(say(previewMessages({ ...none, firstCategoryId: null }, 1, 200_000, null), "vi")).toBe(
      "1 điểm lỗi: chưa tới bậc nào, không bị phạt.",
    );
  });
  it("shows the sentence with the category name", () => {
    expect(panel()).toContain("Deducted from the category Entertainment first.");
  });
  it("says when the result cannot be calculated", () => {
    expect(panel({ preview: null })).toContain(en["budget.sheet.rules.try_error"]);
  });
});

describe("changes become rule term writes", () => {
  const all = terms();
  const valid = (request: unknown) => UpdateRuleTermRequestSchema.parse(request);
  it("sends the whole tier list with one value changed", () => {
    expect(
      valid(ruleRequest({ kind: "tier", index: 1, key: "amountVnd", value: 90_000 }, all, [])),
    ).toEqual({
      term: "tiers",
      value: [
        { points: 3, amountVnd: 50_000 },
        { points: 6, amountVnd: 90_000 },
      ],
    });
  });
  it("sends the whole shown order, with a Want category the order does not list", () => {
    const partial = terms({ deductionOrder: [FUN] });
    expect(wantRows(partial, categories, false).map((r) => r.id)).toEqual([FUN, EAT]);
    expect(wantRows(partial, categories, true).map((r) => r.id)).toEqual([FUN]);
    expect(valid(ruleRequest({ kind: "move", index: 1, delta: -1 }, partial, categories))).toEqual({
      term: "deductionOrder",
      value: [EAT, FUN],
    });
    expect(ruleRequest({ kind: "move", index: 0, delta: -1 }, partial, categories)).toBeNull();
  });
});

describe("routes", () => {
  it("reads the terms and the preview of the viewed cycle", async () => {
    const termsBody = { ok: true, data: view() };
    const previewBody = {
      ok: true,
      data: { ...panelBase.preview!, firstCategoryId: FUN },
    };
    expect(RuleTermsResponseSchema.safeParse(termsBody).success).toBe(true);
    expect(PenaltyPreviewResponseSchema.safeParse(previewBody).success).toBe(true);
    const doFetch = vi.fn(async (url: string) =>
      json(200, url.includes("preview") ? previewBody : termsBody),
    );
    expect(await loadRuleTerms("next", doFetch)).toEqual(view());
    expect((await loadPreview(7, "next", doFetch))?.tierPoints).toBe(6);
    expect(doFetch.mock.calls.map((c) => c[0])).toEqual([
      "/api/settings/rule-terms?cycle=next",
      "/api/penalties/preview?points=7&cycle=next",
    ]);
    expect(await loadRuleTerms("next", async () => refusal(503, "x"))).toBeNull();
    expect(await loadPreview(7, "next", async () => json(200, {}))).toBeNull();
  });
  it("writes a term with PUT and names a refusal", async () => {
    const doFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json(200, { ok: true, data: view() }),
    );
    const request = { term: "weeklyCapVnd", value: 0 } as const;
    expect(await writeRuleTerm(request, doFetch)).toEqual({ ok: true, view: view() });
    expect(doFetch.mock.calls[0]).toEqual([
      "/api/settings/rule-terms",
      expect.objectContaining({ method: "PUT", body: JSON.stringify(request) }),
    ]);
    const refused = async (code: string) => writeRuleTerm(request, async () => refusal(409, code));
    expect(await refused("identity.signed_cycle_locked")).toEqual({
      ok: false,
      errorKey: "budget.sheet.rules.error.signed",
    });
    expect(await refused("identity.invalid_setting")).toEqual({
      ok: false,
      errorKey: "budget.sheet.rules.error.invalid",
    });
    expect(await refused("identity.terms_unavailable")).toEqual({
      ok: false,
      errorKey: "budget.sheet.rules.error.save",
    });
  });
  it("signs a cycle and tells the refusals apart", async () => {
    const contract = {
      id: id(30),
      cycleId: id(9),
      version: 1,
      signedAt: "2026-12-10T01:00:00.000Z",
      summary: {
        budgetRules: {},
        supervisionWindows: [],
        thresholds: [],
        weeklyCapVnd: 1,
        commitRoutines: [],
        penaltySavingsUnlock: { kind: "goal", value: "1" },
      },
    };
    const body = { ok: true, data: { contract } };
    expect(SignContractResponseSchema.safeParse(body).success).toBe(true);
    const doFetch = vi.fn(async (_url: string, _init?: RequestInit) => json(200, body));
    expect(await signCycle(id(9), doFetch)).toEqual({ status: "signed" });
    expect(doFetch.mock.calls[0]).toEqual([
      "/api/contracts/sign",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ cycleId: id(9) }) }),
    ]);
    expect(
      await signCycle(id(9), async () =>
        refusal(409, "budget.account_unconfirmed", { accountIds: [id(20)] }),
      ),
    ).toEqual({ status: "unconfirmed", accountIds: [id(20)] });
    expect(await signCycle(id(9), async () => refusal(409, "budget.plan_invalid"))).toEqual({
      status: "plan_invalid",
    });
    expect(await signCycle(id(9), async () => refusal(503, "budget.terms_unavailable"))).toEqual({
      status: "failed",
    });
  });
});

describe("signing box", () => {
  it("is enabled only when every check matches", () => {
    const ready = sign();
    expect(ready).toContain(en["budget.sheet.sign.note.ready"]);
    expect(ready).not.toContain("aria-disabled");
    const blocked = sign({ problems: 2 });
    expect(blocked).toContain("Cannot sign yet: 2 things to fix in the checks box above.");
    expect(blocked).toContain('aria-disabled="true"');
    expect(blocked).toContain('disabled=""');
    expect(sign({ problems: null })).toContain('aria-disabled="true"');
    const signed = sign({ signed: true });
    expect(signed).toContain(en["budget.sheet.sign.note.signed"]);
    expect(signed).toContain('aria-disabled="true"');
  });
  it("links each unconfirmed account to its card", () => {
    const html = sign({ refusal: { status: "unconfirmed", accountIds: [id(20)] } });
    expect(html).toContain(en["budget.sheet.sign.error.account_unconfirmed"]);
    expect(html).toContain('href="/budget/sheet?tab=accounts&amp;cycle=next"');
    expect(html).toContain("Penalty account");
    expect(sign({ refusal: { status: "failed" } })).toContain(en["budget.sheet.sign.error.failed"]);
  });
});

describe("leaving a field or a tab", () => {
  const blur = (props: { numeric?: boolean; type?: "date" | "text" }, typed: string) => {
    const onCommit = vi.fn();
    const input = TextField({
      value: "2027-03-31",
      revision: 0,
      disabled: false,
      onCommit,
      ...props,
    }) as unknown as { props: { onBlur: (e: unknown) => void } };
    const target = { value: typed };
    input.props.onBlur({ currentTarget: target });
    return { shown: target.value, onCommit };
  };

  it("restores the stored value of a cleared date or number", () => {
    for (const props of [{ type: "date" as const }, { numeric: true }]) {
      const cleared = blur(props, "");
      expect(cleared.shown).toBe("2027-03-31");
      expect(cleared.onCommit).not.toHaveBeenCalled();
    }
    expect(blur({ type: "date" }, "2027-04-01").onCommit).toHaveBeenCalledWith("2027-04-01");
    expect(blur({}, "").onCommit).toHaveBeenCalledWith("");
  });

  it("keeps the signing refusal until the cycle changes", () => {
    const refusal = { status: "unconfirmed" as const, accountIds: [id(20), id(21)] };
    expect(keptRefusal(refusal, "next", "next")).toBe(refusal);
    expect(keptRefusal(refusal, "next", "current")).toBeNull();
  });
});
