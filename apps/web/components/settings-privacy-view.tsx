import { CONSENT_KINDS, type ConsentKind } from "@my-wife/contracts";
import { Fragment } from "react";
import type { SignOutState } from "../lib/account";
import { translate, type Locale } from "../lib/i18n";
import type { PrivacyState, Retention } from "../lib/settings-privacy";
import { CardState } from "./settings-card-state";
import { Switch } from "./settings-switch";

export interface PrivacyActions {
  onToggle: (kind: ConsentKind) => void;
  onGrantCamera: () => void;
  onRetry: () => void;
  onSignOut: () => void;
}

type Texts = Record<
  ConsentKind,
  { label: string; note: string; params?: (retention: Retention) => Record<string, number> }
>;

const own = (kind: ConsentKind) => ({
  label: `settings.privacy.${kind}`,
  note: `settings.privacy.${kind}.note`,
});

const TEXTS: Texts = {
  camera: own("camera"),
  wake_photo: { ...own("wake_photo"), params: (r) => ({ hours: r.wakePhotoHours }) },
  evidence: {
    label: "privacy.consent.evidence",
    note: "settings.privacy.evidence.note",
    params: (r) => ({ days: r.evidenceDays }),
  },
  email: { ...own("email"), params: (r) => ({ days: r.mailDays }) },
  bank: { label: "privacy.consent.bank", note: "privacy.consent.bank.help" },
  google_sync: own("google_sync"),
  apple_calendar_sync: own("apple_calendar_sync"),
};

function Consents({
  locale,
  state,
  actions,
}: {
  locale: Locale;
  state: PrivacyState;
  actions: PrivacyActions;
}) {
  const t = (key: string, params?: Record<string, number>) => translate(locale, key, params);
  return (
    <>
      <p className="settings-note">{t("settings.privacy.help")}</p>
      {state.cameraBlocked ? (
        <>
          <div role="alert" className="settings-camera-alert">
            <span className="settings-camera-alert-text">
              {t("settings.privacy.camera_blocked")}
            </span>
            <button
              type="button"
              className="settings-save"
              aria-busy={state.busy === "camera"}
              disabled={state.busy !== null}
              onClick={actions.onGrantCamera}
            >
              {t("settings.privacy.camera_grant")}
            </button>
          </div>
          {state.cameraRefused ? (
            <p role="alert" className="settings-alert">
              {t("onboarding.connect.error.camera.blocked")}
            </p>
          ) : null}
        </>
      ) : null}
      {CONSENT_KINDS.map((kind) => {
        const { label, note, params } = TEXTS[kind];
        const line = state.lines[kind];
        return (
          <Fragment key={kind}>
            <Switch
              label={t(label)}
              note={t(note, params?.(state.retention))}
              checked={state.agreed[kind] && !(kind === "camera" && state.cameraBlocked)}
              busy={state.busy === kind}
              onToggle={() => actions.onToggle(kind)}
            />
            {line ? (
              <p role="alert" className="settings-alert">
                {t(line)}
              </p>
            ) : null}
          </Fragment>
        );
      })}
    </>
  );
}

/** The two cards of the section: the permissions, then the account. */
export function SettingsPrivacyView({
  locale,
  state,
  email,
  signOutState,
  actions,
}: {
  locale: Locale;
  state: PrivacyState;
  email: string;
  signOutState: SignOutState;
  actions: PrivacyActions;
}) {
  const t = (key: string) => translate(locale, key);
  return (
    <>
      <section
        className="settings-card settings-card-even"
        aria-labelledby="settings-consent-title"
      >
        <h2 id="settings-consent-title" className="settings-card-title">
          {t("settings.privacy.title")}
        </h2>
        {state.status === "ready" ? (
          <Consents locale={locale} state={state} actions={actions} />
        ) : (
          <CardState locale={locale} status={state.status} onRetry={actions.onRetry} />
        )}
      </section>
      <section
        className="settings-card settings-card-even"
        aria-labelledby="settings-account-title"
      >
        <h2 id="settings-account-title" className="settings-card-title">
          {t("settings.privacy.account")}
        </h2>
        <div className="settings-account">
          <span className="settings-account-text">
            <span className="settings-account-label">{t("settings.privacy.account.gmail")}</span>
            <span className="settings-account-email">{email}</span>
          </span>
          <button
            type="button"
            className="settings-cancel"
            aria-busy={signOutState === "busy"}
            disabled={signOutState === "busy"}
            onClick={actions.onSignOut}
          >
            {t(signOutState === "busy" ? "topbar.signing_out" : "topbar.sign_out")}
          </button>
        </div>
        {signOutState === "failed" ? (
          <p role="alert" className="settings-alert">
            {t("topbar.sign_out_failed")}
          </p>
        ) : null}
      </section>
    </>
  );
}
