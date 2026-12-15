import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi as vitest } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import { OnboardingWizardView } from "../components/onboarding-wizard-view";
import { QUESTIONS, buildAnswers, finishQuestions, type Previews } from "../lib/onboarding";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const budget = {
  cycle: { weeks: 4, firstDay: "2026-11-26" },
  categories: [{ id: "c1", name: "Food", shortCode: "AN", cycleLimitVnd: 2_700_000 }],
};

/** A fake gateway: records calls and answers the four onboarding routes. */
function gateway(overrides: Record<string, () => Response> = {}) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const key = `${init?.method ?? "GET"} ${url}`;
    if (overrides[key]) return overrides[key]!();
    if (url === "/api/onboarding/setup-answers") return json(200, { ok: true, data: {} });
    if (url === "/api/onboarding/steps") return json(200, { ok: true, data: {} });
    if (url === "/api/budget/sample-cycle") return json(200, { ok: true, data: budget });
    return json(404, {});
  };
  return { f: f as never, calls };
}

const noWait = async () => {};

describe("questions", () => {
  it("has wake time, sleep start and cycle weeks, all with locale keys", () => {
    expect(QUESTIONS.map((q) => q.setting)).toEqual([
      "routine.wake.time",
      "routine.sleep.start",
      "budget.cycle_weeks",
    ]);
    for (const q of QUESTIONS) {
      expect(vi).toHaveProperty([q.labelKey]);
      expect(en).toHaveProperty([q.labelKey]);
    }
  });

  it("keeps only filled, valid answers", () => {
    expect(
      buildAnswers({
        "routine.wake.time": "06:30",
        "routine.sleep.start": "",
        "budget.cycle_weeks": "5",
      }),
    ).toEqual({ ok: true, answers: { "routine.wake.time": "06:30", "budget.cycle_weeks": 5 } });
    expect(buildAnswers({})).toEqual({ ok: true, answers: {} });
    expect(buildAnswers({ "routine.wake.time": "25:99" }).ok).toBe(false);
    expect(buildAnswers({ "budget.cycle_weeks": "0" }).ok).toBe(false);
  });
});

describe("finishQuestions", () => {
  it("saves the answers, completes the step and returns the generated budget", async () => {
    const { f, calls } = gateway();
    const result = await finishQuestions({ "routine.wake.time": "06:30" }, false, {
      fetch: f,
      sleep: noWait,
    });
    expect(result).toEqual({ ok: true, previews: { budget } });
    expect(calls[0]).toMatchObject({
      url: "/api/onboarding/setup-answers",
      method: "POST",
      body: { answers: { "routine.wake.time": "06:30" } },
    });
    expect(calls[1]).toMatchObject({
      url: "/api/onboarding/steps",
      body: { step: "qa_templates", skipped: false },
    });
  });

  it("on Skip sends no answers, completes the step as skipped and shows the standard templates", async () => {
    const { f, calls } = gateway();
    const result = await finishQuestions({}, true, { fetch: f, sleep: noWait });
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.url === "/api/onboarding/setup-answers")).toBe(false);
    expect(calls[0]).toMatchObject({ body: { step: "qa_templates", skipped: true } });
    expect(calls.map((c) => c.url)).toContain("/api/budget/sample-cycle");
  });

  it("does not complete the step when saving answers fails", async () => {
    const { f, calls } = gateway({
      "POST /api/onboarding/setup-answers": () => json(400, { ok: false }),
    });
    const result = await finishQuestions({ "budget.cycle_weeks": 4 }, false, {
      fetch: f,
      sleep: noWait,
    });
    expect(result).toEqual({ ok: false, errorKey: "onboarding.error.save" });
    expect(calls.some((c) => c.url === "/api/onboarding/steps")).toBe(false);
  });

  it("waits for the previews to be generated and then gives up with an error", async () => {
    let n = 0;
    const slow = gateway({
      "GET /api/budget/sample-cycle": () =>
        ++n < 3 ? json(404, { ok: false }) : json(200, { ok: true, data: budget }),
    });
    const sleep = vitest.fn(noWait);
    expect((await finishQuestions({}, true, { fetch: slow.f, sleep })).ok).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(2);

    const never = gateway({ "GET /api/budget/sample-cycle": () => json(404, { ok: false }) });
    expect(await finishQuestions({}, true, { fetch: never.f, sleep: noWait, attempts: 3 })).toEqual(
      { ok: false, errorKey: "onboarding.error.previews" },
    );
  });
});

describe("OnboardingWizardView", () => {
  const view = (props: Record<string, unknown>) =>
    renderToStaticMarkup(
      createElement(OnboardingWizardView, {
        locale: "vi",
        phase: "questions",
        values: {},
        busy: false,
        errorKey: null,
        previews: null,
        onChange: () => {},
        onContinue: () => {},
        onSkip: () => {},
        onRetry: () => {},
        ...props,
      } as never),
    );

  it("shows every question with a Skip button, in both locales", () => {
    const html = view({});
    for (const q of QUESTIONS) expect(html).toContain((vi as Record<string, string>)[q.labelKey]);
    expect(html).toContain(vi["onboarding.skip"]);
    expect(html).toContain(vi["onboarding.continue"]);
    expect(view({ locale: "en" })).toContain(en["onboarding.skip"]);
  });

  it("shows loading and error states", () => {
    expect(view({ phase: "loading" })).toContain(vi["onboarding.loading"]);
    expect(view({ errorKey: "onboarding.error.previews" })).toContain(
      vi["onboarding.error.previews"],
    );
  });

  it("shows the generated budget for review", () => {
    const previews: Previews = { budget };
    const html = view({ phase: "review", previews });
    expect(html).toContain("Food");
    expect(html).toContain(new Intl.NumberFormat("vi-VN").format(2_700_000));
  });

  it("has an empty state when a preview has no rows", () => {
    const html = view({
      phase: "review",
      previews: { budget: { ...budget, categories: [] } },
    });
    expect(html).toContain(vi["onboarding.review.budget_empty"]);
  });

  it("has no sample schedule section or locale keys any more", () => {
    const html = view({ phase: "review", previews: { budget } });
    expect(html).not.toContain("onboarding.review.schedule");
    expect(Object.keys(vi).some((k) => k.startsWith("onboarding.review.schedule"))).toBe(false);
    expect(Object.keys(vi).some((k) => k.startsWith("schedule.sample."))).toBe(false);
    expect(Object.keys(en).some((k) => k.startsWith("schedule.sample."))).toBe(false);
  });
});
