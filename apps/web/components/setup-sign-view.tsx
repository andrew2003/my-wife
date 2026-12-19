import type { OnboardingStep } from "../lib/onboarding";
import { translate, type Locale } from "../lib/i18n";

export interface SignAlert {
  /** Locale key. */
  key: string;
  /** Setup items that are still open. */
  missing?: readonly OnboardingStep[];
}

export interface SetupSignViewProps {
  locale: Locale;
  agreed: boolean;
  busy: boolean;
  alert: SignAlert | null;
  onToggle: () => void;
  onSign: () => void;
}

/** Step 5 of the canvas (`Onboarding`): the five commitment lines and the signature. */
export function SetupSignView(props: SetupSignViewProps) {
  const { locale, agreed, alert } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  return (
    <div className="setup-step">
      <h2>{t("onboarding.sign.title")}</h2>
      {[1, 2, 3, 4, 5].map((n) => (
        <div key={n} className="setup-term">
          <span className="setup-term-dot" aria-hidden="true" />
          <span>{t(`onboarding.sign.term${n}`)}</span>
        </div>
      ))}
      <button
        type="button"
        className="setup-toggle setup-agree"
        aria-pressed={agreed}
        disabled={props.busy}
        onClick={props.onToggle}
      >
        {t(agreed ? "onboarding.sign.agreed" : "onboarding.sign.agree")}
      </button>
      {agreed ? (
        <button
          type="button"
          className="setup-sign"
          onClick={props.onSign}
          disabled={props.busy}
          aria-busy={props.busy || undefined}
        >
          {t("onboarding.sign.action")}
        </button>
      ) : null}
      {alert ? (
        <p className="setup-alert" role="alert">
          {t(alert.key, {
            items: (alert.missing ?? [])
              .map((step) => t(`onboarding.sign.missing.${step}`))
              .join(", "),
          })}
        </p>
      ) : null}
    </div>
  );
}
