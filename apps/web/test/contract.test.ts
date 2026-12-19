import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { SetupSignView, type SetupSignViewProps } from "../components/setup-sign-view";
import { loadSigningCycle, signContract } from "../lib/contract";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const contract = {
  id: "k1",
  cycleId: "cycle-1",
  version: 1,
  signedAt: "2026-12-19T00:00:00.000Z",
  summary: {
    budgetRules: {},
    supervisionWindows: [],
    thresholds: [],
    weeklyCapVnd: 0,
    commitRoutines: [],
    penaltySavingsUnlock: { kind: "goal", value: "g" },
  },
};
const progress = (missing: string[]) => () =>
  json(200, {
    ok: true,
    data: { state: "onboarding", items: [], resumeStep: null, missing },
  });
const answers: Record<string, () => Response> = {
  "/api/onboarding/progress": progress(["sign_contract"]),
  "/api/contracts/sign": () => json(200, { ok: true, data: { contract } }),
  "/api/onboarding/steps": () =>
    json(200, { ok: true, data: { step: "sign_contract", skipped: false } }),
  "/api/onboarding/finish": () => json(200, { ok: true, data: { state: "active" } }),
};
function gateway(overrides: Record<string, () => Response> = {}) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return (overrides[url] ?? answers[url])?.() ?? json(500, {});
  };
  return { f, calls };
}

describe("signContract", () => {
  it("signs, records the step, then finishes setup, once only the contract is open", async () => {
    const g = gateway();
    expect(await signContract("cycle-1", { fetch: g.f })).toEqual({ ok: true });
    expect(g.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ["GET", "/api/onboarding/progress", undefined],
      ["POST", "/api/contracts/sign", { cycleId: "cycle-1" }],
      ["POST", "/api/onboarding/steps", { step: "sign_contract", skipped: false }],
      ["POST", "/api/onboarding/finish", undefined],
    ]);
  });

  it.each([
    ["/api/onboarding/progress", "onboarding.sign.error.sign", 1],
    ["/api/contracts/sign", "onboarding.sign.error.sign", 2],
    ["/api/onboarding/steps", "onboarding.sign.error.finish", 3],
    ["/api/onboarding/finish", "onboarding.sign.error.finish", 4],
  ])("stops when %s fails", async (url, errorKey, calls) => {
    const g = gateway({ [url]: () => json(500, { ok: false }) });
    expect(await signContract("cycle-1", { fetch: g.f })).toEqual({ ok: false, errorKey });
    expect(g.calls).toHaveLength(calls);
  });

  it("signs nothing while another required item is open, and names them", async () => {
    const g = gateway({
      "/api/onboarding/progress": progress(["llm_key", "sign_contract", "bank_accounts"]),
    });
    expect(await signContract("cycle-1", { fetch: g.f })).toEqual({
      ok: false,
      errorKey: "onboarding.sign.error.incomplete",
      missing: ["llm_key", "bank_accounts"],
    });
    expect(g.calls.map((c) => c.url)).toEqual(["/api/onboarding/progress"]);
  });

  it("names the items finishing still misses", async () => {
    const error = { code: "identity.setup_incomplete", missing: ["llm_key", "bank_accounts"] };
    const g = gateway({ "/api/onboarding/finish": () => json(409, { ok: false, error }) });
    expect(await signContract("cycle-1", { fetch: g.f })).toEqual({
      ok: false,
      errorKey: "onboarding.sign.error.incomplete",
      missing: ["llm_key", "bank_accounts"],
    });
  });
});

describe("loadSigningCycle", () => {
  const cycleGateway = (status: number, body: unknown) =>
    gateway({ "/api/budget/overview": () => json(status, body) });

  it("reads the cycle from the overview, never the sample cycle", async () => {
    const data = {
      cycle: {
        id: "0190a0a0-0000-7000-8000-000000000001",
        sequence: 1,
        weeks: 4,
        firstDay: "2026-12-19",
        state: "draft",
        openedAt: null,
        closedAt: null,
        commitmentId: null,
      },
      weekIndex: 1,
      cycleTotalVnd: 0,
      weekLimitVnd: 0,
      weekSpentVnd: 0,
      cycleSpentVnd: 0,
      cycleRemainingVnd: 0,
      todaySpentVnd: 0,
      todayInVnd: 0,
      weekInVnd: 0,
      cycleInVnd: 0,
      bankAccounts: [],
      categories: [],
      transactions: [],
      anomalies: [],
    };
    const g = cycleGateway(200, { ok: true, data });
    expect(await loadSigningCycle({ fetch: g.f })).toEqual({ ok: true, cycleId: data.cycle.id });
    expect(g.calls.map((c) => c.url)).toEqual(["/api/budget/overview"]);
  });

  it.each([
    [404, "budget.cycle_not_found", "onboarding.sign.error.noCycle"],
    [502, "gateway.unavailable", "onboarding.sign.error"],
  ])("is an error state on %i %s", async (status, code, errorKey) => {
    const g = cycleGateway(status, { ok: false, error: { code } });
    expect(await loadSigningCycle({ fetch: g.f })).toEqual({ ok: false, errorKey });
  });
});

describe.each(["vi", "en"] as const)("setup step 5 (%s)", (locale) => {
  const catalog = (locale === "vi" ? vi : en) as Record<string, string>;
  const t = (key: string) => {
    expect(catalog, key).toHaveProperty([key]);
    return renderToStaticMarkup(createElement("i", null, catalog[key])).slice(3, -4);
  };
  const view = (props: Partial<SetupSignViewProps> = {}) =>
    renderToStaticMarkup(
      createElement(SetupSignView, {
        locale,
        agreed: false,
        busy: false,
        alert: null,
        onToggle: () => {},
        onSign: () => {},
        ...props,
      }),
    );

  it("shows five terms and the toggle, and no Sign button before agreeing", () => {
    const html = view();
    expect(html).toContain(t("onboarding.sign.title"));
    for (const n of [1, 2, 3, 4, 5]) expect(html).toContain(t(`onboarding.sign.term${n}`));
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain(t("onboarding.sign.agree"));
    expect(html).not.toContain(t("onboarding.sign.action"));
  });

  it("offers Sign once agreed, and says what went wrong", () => {
    const html = view({ agreed: true, alert: { key: "onboarding.sign.error.sign" } });
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain(t("onboarding.sign.agreed"));
    expect(html).toContain(t("onboarding.sign.action"));
    expect(html).toContain(t("onboarding.sign.error.sign"));
  });

  it("names the missing items", () => {
    const html = view({
      agreed: true,
      alert: { key: "onboarding.sign.error.incomplete", missing: ["llm_key", "bank_accounts"] },
    });
    expect(html).toContain(catalog["onboarding.sign.missing.llm_key"]!);
    expect(html).toContain(catalog["onboarding.sign.missing.bank_accounts"]!);
  });
});
