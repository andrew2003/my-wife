import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import vi from "../locales/vi.json";
import {
  OnboardingWizardView,
  type OnboardingWizardViewProps,
} from "../components/onboarding-wizard-view";
import { QUESTIONS, TOUR_SCREENS } from "../lib/onboarding";

const catalogs = { vi, en } as unknown as Record<"vi" | "en", Record<string, string>>;

const noop = () => {};
const base: OnboardingWizardViewProps = {
  locale: "vi",
  email: "a@example.com",
  mode: "light",
  artAvailable: false,
  status: "ready",
  step: 1,
  done: new Set<number>(),
  missingLeft: 0,
  form: {},
  placeholders: { cycleTotal: "10.000.000 ₫", cycleWeeks: "4" },
  pending: null,
  alert: null,
  contract: null,
  connections: null,
  mail: null,
  onStep: noop,
  onLanguage: noop,
  onChange: noop,
  onBack: noop,
  onSkip: noop,
  onContinue: noop,
  onRetry: noop,
};
const view = (props: Partial<OnboardingWizardViewProps> = {}) =>
  renderToStaticMarkup(createElement(OnboardingWizardView, { ...base, ...props }));

/** Asserts that the texts appear in the markup in this order. */
function inOrder(html: string, texts: string[]) {
  let from = 0;
  for (const text of texts) {
    const at = html.indexOf(text, from);
    expect(at, `"${text}" after position ${from}`).toBeGreaterThanOrEqual(0);
    from = at + text.length;
  }
}

const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map((m) => ({
    attrs: m[1]!,
    text: m[2]!.replace(/<[^>]*>/g, ""),
  }));
const button = (html: string, text: string) => buttons(html).find((b) => b.text === text);
const escaped = (text: string) => renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);

const STEPS = [1, 2, 3, 4, 5];

describe.each(["vi", "en"] as const)("setup screen (%s)", (locale) => {
  const t = (key: string) => escaped(catalogs[locale][key]!);
  const render = (props: Partial<OnboardingWizardViewProps> = {}) => view({ locale, ...props });

  it("has the header, heading, legend, step nav, card and aside in order", () => {
    inOrder(render(), [
      "<header",
      t("app.name"),
      t("onboarding.signedIn").replace("{email}", "a@example.com"),
      t("onboarding.firstOnly"),
      "<h1",
      t("onboarding.title"),
      t("onboarding.stepLine").replace("{n}", "1").replace("{kind}", t("onboarding.kind.optional")),
      t("onboarding.tag.required"),
      t("onboarding.legend.required"),
      t("onboarding.tag.optional"),
      t("onboarding.legend.optional"),
      `<nav class="setup-steps" aria-label="${t("onboarding.steps.label")}"`,
      ...STEPS.map((n) => t(`onboarding.step.${n}`)),
      "<section",
      "<aside",
      'role="status"',
      t("onboarding.say.1"),
      "setup-figure",
    ]);
  });

  it("marks the current step and tags 1 and 2 optional, 3 to 5 required", () => {
    const html = render({ step: 2 });
    const pills = buttons(html.slice(html.indexOf("<nav"), html.indexOf("</nav>")));
    expect(pills.map((p) => p.text)).toEqual(
      STEPS.map((n) => {
        const tag = t(n > 2 ? "onboarding.tag.required" : "onboarding.tag.optional");
        return `${n}${t(`onboarding.step.${n}`)}${tag}`;
      }),
    );
    expect(pills.map((p) => p.attrs.includes('aria-current="step"'))).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(render({ step: 3 })).toContain(t("onboarding.kind.required"));
  });

  it("turns the number of a done step green", () => {
    const html = render({ step: 2, done: new Set([1]) });
    expect(html.match(/data-done="true"/g)).toHaveLength(1);
  });

  it("has no language switch, dark switch or account menu", () => {
    const html = render({ step: 3 });
    expect(html).not.toContain("locale-switch");
    expect(html).not.toContain("mw-icon-button");
    expect(html).not.toContain('href="/locale');
  });

  it("step 1: language row, seven tour cards, then Skip and Continue", () => {
    const html = render();
    inOrder(html, [
      t("onboarding.lang.title"),
      `aria-label="${t("onboarding.lang.label")}"`,
      "Tiếng Việt",
      "English",
      t("onboarding.lang.note"),
      t("onboarding.tour.title"),
      ...TOUR_SCREENS.flatMap((id) => [
        t(`onboarding.tour.${id}.name`),
        t(`onboarding.tour.${id}.text`),
      ]),
      t("onboarding.skip"),
      t("onboarding.continue"),
    ]);
    expect(button(html, "Tiếng Việt")!.attrs).toContain(`aria-pressed="${locale === "vi"}"`);
    expect(button(html, "English")!.attrs).toContain(`aria-pressed="${locale === "en"}"`);
    expect(button(html, t("onboarding.back"))).toBeUndefined();
  });

  it("step 2: intro and exactly ten labelled inputs, then Back, Skip and Continue", () => {
    const html = render({ step: 2 });
    inOrder(html, [
      t("onboarding.qa.title"),
      t("onboarding.qa.intro"),
      ...QUESTIONS.map((q) => t(q.labelKey)),
      t("onboarding.back"),
      t("onboarding.skip"),
      t("onboarding.continue"),
    ]);
    const inputs = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0].toLowerCase());
    expect(inputs).toHaveLength(10);
    expect(inputs.filter((i) => i.includes('type="time"'))).toHaveLength(6);
    expect(inputs.filter((i) => i.includes('inputmode="numeric"'))).toHaveLength(2);
    expect(inputs[6]).toContain('placeholder="10.000.000 ₫"');
    expect(inputs[7]).toContain('placeholder="4"');
    expect(inputs[8]).toContain('maxlength="500"');
    expect(inputs[9]).toContain('maxlength="100"');
    expect(inputs[8]).toContain(t("onboarding.qa.fixedCosts.placeholder").toLowerCase());
    expect(inputs[9]).toContain(t("onboarding.qa.bank.placeholder").toLowerCase());
  });

  it("step 2: shows the typed budget grouped as VND", () => {
    const html = render({ step: 2, form: { "budget.cycle_total_vnd": "9000000" } });
    expect(html).toContain('value="9.000.000"');
  });

  it("step 3: the connections card, then Back and Continue, with no Skip", () => {
    const html = render({ step: 3, connections: createElement("p", null, "CONNECT") });
    inOrder(html, ["<section", "CONNECT", t("onboarding.back"), t("onboarding.continue")]);
    expect(button(html, t("onboarding.skip"))).toBeUndefined();
  });

  it("step 3: hides Continue while a required item is open", () => {
    const html = render({ step: 3, missingLeft: 2 });
    expect(html).toContain(t("onboarding.requiredLeft").replace("{count}", "2"));
    expect(button(html, t("onboarding.continue"))).toBeUndefined();
  });

  it("step 4: the bank mail card, then Back, with no Skip", () => {
    const html = render({ step: 4, mail: createElement("p", null, "MAIL") });
    inOrder(html, ["<section", "MAIL", t("onboarding.back"), t("onboarding.continue")]);
    expect(button(html, t("onboarding.skip"))).toBeUndefined();
  });

  it("step 4: hides Continue while a required item is open", () => {
    const html = render({ step: 4, missingLeft: 2 });
    expect(html).toContain(t("onboarding.requiredLeft").replace("{count}", "2"));
    expect(button(html, t("onboarding.continue"))).toBeUndefined();
  });

  it("step 5: the contract sits inside the section, with Back only", () => {
    const html = render({ step: 5, contract: createElement("p", null, "CONTRACT") });
    inOrder(html, ["<section", "CONTRACT", t("onboarding.back"), "</section>"]);
    expect(button(html, t("onboarding.continue"))).toBeUndefined();
    expect(button(html, t("onboarding.skip"))).toBeUndefined();
  });

  it("shows loading and error states inside the card, keeping the shell", () => {
    for (const status of ["loading", "error"] as const) {
      const html = render({ status });
      expect(html).toContain(t("onboarding.title"));
      expect(html).toContain(t("onboarding.say.1"));
      expect(html).toContain("<nav");
      expect(html).not.toContain(t("onboarding.lang.title"));
      expect(button(html, t("onboarding.continue"))).toBeUndefined();
    }
    expect(render({ status: "loading" })).toContain(t("onboarding.loading"));
    const error = render({ status: "error" });
    expect(error).toContain(t("onboarding.error.load"));
    expect(button(error, t("onboarding.retry"))).toBeDefined();
  });

  it("shows the alert above the footer", () => {
    inOrder(render({ alert: "OOPS" }), [
      t("onboarding.tour.title"),
      'role="alert"',
      "OOPS",
      t("onboarding.skip"),
    ]);
  });

  it("disables only the pressed button while saving", () => {
    const html = render({ pending: "continue" });
    expect(button(html, t("onboarding.continue"))!.attrs).toContain('aria-busy="true"');
    expect(button(html, t("onboarding.continue"))!.attrs).toContain("disabled");
    expect(button(html, t("onboarding.skip"))!.attrs).not.toContain("disabled");
  });
});

describe("setup copy", () => {
  it("has every literal key of the screen in both locales", () => {
    const sources = ["onboarding-wizard-view", "onboarding-wizard"]
      .map((f) => readFileSync(join(import.meta.dirname, "..", "components", `${f}.tsx`), "utf8"))
      .join("\n");
    const keys = [...sources.matchAll(/"(onboarding\.[a-zA-Z0-9_.]*[a-zA-Z0-9_])"/g)].map(
      (m) => m[1]!,
    );
    expect(keys.length).toBeGreaterThan(10);
    for (const key of keys) {
      expect(vi, key).toHaveProperty([key]);
      expect(en, key).toHaveProperty([key]);
    }
    for (const step of STEPS) expect(view({ step })).not.toMatch(/onboarding\.[a-z]/);
  });

  it("dropped the old wizard and tour keys", () => {
    for (const catalog of Object.values(catalogs)) {
      const old = Object.keys(catalog).filter((k) =>
        /^(tour\.|onboarding\.(q\.|review\.|questions\.|open$))/.test(k),
      );
      expect(old).toEqual([]);
    }
  });
});
