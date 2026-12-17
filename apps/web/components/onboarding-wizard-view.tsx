import type { ReactNode } from "react";
import { translate, type Locale } from "../lib/i18n";
import { QUESTIONS, TOUR_SCREENS, type FormValues, type QuestionKey } from "../lib/onboarding";
import { digitsOnly } from "../lib/money-input";
import type { Mode } from "../lib/theme";
import { Mascot } from "./mascot";
import { ScreenState, stateKeys } from "./screen-state";

export type SetupStatus = "loading" | "ready" | "error";
/** The button whose save is running. */
export type SetupPending = "vi" | "en" | "skip" | "continue" | null;

export interface OnboardingWizardViewProps {
  locale: Locale;
  email: string;
  mode: Mode;
  artAvailable: boolean;
  status: SetupStatus;
  /** 1 to 5. */
  step: number;
  /** Steps whose progress items are done. */
  done: ReadonlySet<number>;
  /** Required items still open in this step. */
  missingLeft: number;
  form: FormValues;
  placeholders: { cycleTotal: string; cycleWeeks: string };
  pending: SetupPending;
  /** Translated text of the last failed save. */
  alert: string | null;
  /** Content of step 3. */
  connections: ReactNode;
  /** Content of step 5. */
  contract: ReactNode;
  onStep: (step: number) => void;
  onLanguage: (locale: Locale) => void;
  onChange: (key: QuestionKey, value: string) => void;
  onBack: () => void;
  onSkip: () => void;
  onContinue: () => void;
  /** Reads progress and settings again. */
  onRetry: () => void;
}

const STEPS = [
  { no: 1, required: false, labelKey: "onboarding.step.1", sayKey: "onboarding.say.1" },
  { no: 2, required: false, labelKey: "onboarding.step.2", sayKey: "onboarding.say.2" },
  { no: 3, required: true, labelKey: "onboarding.step.3", sayKey: "onboarding.say.3" },
  { no: 4, required: true, labelKey: "onboarding.step.4", sayKey: "onboarding.say.4" },
  { no: 5, required: true, labelKey: "onboarding.step.5", sayKey: "onboarding.say.5" },
] as const;

const LANGUAGES = [
  { id: "vi", labelKey: "onboarding.lang.vi" },
  { id: "en", labelKey: "onboarding.lang.en" },
] as const;

const tagClass = (required: boolean) => `setup-tag${required ? " setup-tag-required" : ""}`;
const busy = (on: boolean) => ({ disabled: on, "aria-busy": on || undefined });

/** Dots as thousands marks, as on every money field. */
const grouped = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

/** The first-time setup screen of the canvas (`Onboarding`). State lives in the client wrapper. */
export function OnboardingWizardView(props: OnboardingWizardViewProps) {
  const { locale, step, status, mode, artAvailable } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const current = STEPS[step - 1] ?? STEPS[0];
  const tag = (required: boolean) =>
    t(required ? "onboarding.tag.required" : "onboarding.tag.optional");
  // Shown on steps 3 and 4. Step 4 has no screen yet (issue 667), so only step 3 holds Continue.
  const itemsLeft = props.missingLeft > 0 && (step === 3 || step === 4);
  const blocked = itemsLeft && step === 3;

  return (
    <div className="setup">
      <header className="setup-header">
        <span className="setup-brand">
          <span className="mw-logo">
            <Mascot artKey="logo" size="small" alt="" available={artAvailable} mode={mode} />
          </span>
          <span className="mw-brand-name">{t("app.name")}</span>
        </span>
        <span className="setup-spacer" />
        <span className="setup-chip setup-chip-signed">
          <span className="setup-dot" aria-hidden="true" />
          {t("onboarding.signedIn", { email: props.email })}
        </span>
        <span className="setup-chip setup-chip-first">{t("onboarding.firstOnly")}</span>
      </header>
      <div className="setup-body">
        <main className="setup-main">
          <div className="setup-heading">
            <h1>{t("onboarding.title")}</h1>
            <span>
              {t("onboarding.stepLine", {
                n: step,
                kind: t(current.required ? "onboarding.kind.required" : "onboarding.kind.optional"),
              })}
            </span>
            <div className="setup-legend">
              <span className={tagClass(true)}>{tag(true)}</span>
              <span>{t("onboarding.legend.required")}</span>
              <span className={tagClass(false)}>{tag(false)}</span>
              <span>{t("onboarding.legend.optional")}</span>
            </div>
          </div>
          <nav className="setup-steps" aria-label={t("onboarding.steps.label")}>
            {STEPS.map((s) => (
              <button
                key={s.no}
                type="button"
                className="setup-pill"
                aria-current={s.no === step ? "step" : undefined}
                onClick={() => props.onStep(s.no)}
              >
                <span className="setup-number" data-done={props.done.has(s.no) || undefined}>
                  {s.no}
                </span>
                {t(s.labelKey)}
                <span className={tagClass(s.required)}>{tag(s.required)}</span>
              </button>
            ))}
          </nav>
          <section className="setup-card">
            {status !== "ready" ? (
              <ScreenState
                locale={locale}
                kind={status}
                keys={stateKeys("onboarding", { error: "onboarding.error.load" })}
                onRetry={props.onRetry}
                height="20rem"
              />
            ) : (
              <>
                {step === 1 ? <LanguageAndTour {...props} /> : null}
                {step === 2 ? <Questions {...props} /> : null}
                {step === 3 ? props.connections : null}
                {step === 4 ? (
                  <div className="setup-step">
                    <h2>{t(current.labelKey)}</h2>
                    <p className="setup-muted">{t("onboarding.comingSoon")}</p>
                  </div>
                ) : null}
                {step === 5 ? <div className="setup-step">{props.contract}</div> : null}
                {props.alert ? (
                  <p className="setup-alert" role="alert">
                    {props.alert}
                  </p>
                ) : null}
                <div className="setup-footer">
                  {step > 1 ? (
                    <button type="button" className="setup-button" onClick={props.onBack}>
                      {t("onboarding.back")}
                    </button>
                  ) : null}
                  <span className="setup-spacer" />
                  {itemsLeft ? (
                    <span className="setup-left" role="status">
                      {t("onboarding.requiredLeft", { count: props.missingLeft })}
                    </span>
                  ) : null}
                  {!current.required ? (
                    <button
                      type="button"
                      className="setup-button setup-button-skip"
                      onClick={props.onSkip}
                      {...busy(props.pending === "skip")}
                    >
                      {t("onboarding.skip")}
                    </button>
                  ) : null}
                  {step < 5 && !blocked ? (
                    <button
                      type="button"
                      className="setup-button setup-button-primary"
                      onClick={props.onContinue}
                      {...busy(props.pending === "continue")}
                    >
                      {t("onboarding.continue")}
                    </button>
                  ) : null}
                </div>
              </>
            )}
          </section>
        </main>
        <aside className="setup-aside">
          <div className="setup-bubble" role="status">
            {t(current.sayKey)}
          </div>
          <div className="setup-figure">
            <Mascot
              artKey="dress-full"
              size="large"
              alt={t("companion.art_alt")}
              available={artAvailable}
              mode={mode}
            />
          </div>
        </aside>
      </div>
    </div>
  );
}

function LanguageAndTour({ locale, pending, onLanguage }: OnboardingWizardViewProps) {
  const t = (key: string) => translate(locale, key);
  return (
    <div className="setup-step">
      <div className="setup-row">
        <span className="setup-question">{t("onboarding.lang.title")}</span>
        <div role="group" aria-label={t("onboarding.lang.label")} className="setup-languages">
          {LANGUAGES.map(({ id, labelKey }) => (
            <button
              key={id}
              type="button"
              lang={id}
              className="setup-language"
              aria-pressed={id === locale}
              onClick={() => onLanguage(id)}
              {...busy(pending === id)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
        <span className="setup-note">{t("onboarding.lang.note")}</span>
      </div>
      <h2>{t("onboarding.tour.title")}</h2>
      <div className="setup-grid">
        {TOUR_SCREENS.map((id) => (
          <div key={id} className="setup-tour-card">
            <span className="setup-tour-name">{t(`onboarding.tour.${id}.name`)}</span>
            <span className="setup-note">{t(`onboarding.tour.${id}.text`)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Questions({ locale, form, placeholders, onChange }: OnboardingWizardViewProps) {
  const t = (key: string) => translate(locale, key);
  return (
    <div className="setup-step">
      <h2>{t("onboarding.qa.title")}</h2>
      <span className="setup-muted">{t("onboarding.qa.intro")}</span>
      <div className="setup-grid setup-fields">
        {QUESTIONS.map((q) => {
          const value = form[q.key] ?? "";
          const numeric = q.type === "money" || q.type === "count";
          const placeholder =
            q.type === "money"
              ? placeholders.cycleTotal
              : q.type === "count"
                ? placeholders.cycleWeeks
                : "placeholderKey" in q
                  ? t(q.placeholderKey)
                  : undefined;
          return (
            <label key={q.key}>
              {t(q.labelKey)}
              <input
                type={q.type === "time" ? "time" : "text"}
                name={q.key}
                inputMode={numeric ? "numeric" : undefined}
                maxLength={"maxLength" in q ? q.maxLength : undefined}
                placeholder={placeholder}
                autoComplete="off"
                value={q.type === "money" ? grouped(value) : value}
                onChange={(e) =>
                  onChange(q.key, numeric ? digitsOnly(e.target.value) : e.target.value)
                }
              />
            </label>
          );
        })}
      </div>
    </div>
  );
}
