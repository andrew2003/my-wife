"use client";

import { useEffect, useState } from "react";
import { translate, type Locale } from "../lib/i18n";
import type { SignInErrorKey } from "../lib/sign-in";
import { DEFAULT_SKIN, type Mode } from "../lib/theme";
import { DarkSwitch } from "./dark-switch";
import { LocaleSwitch } from "./locale-switch";
import { Mascot } from "./mascot";
import { SignInButton } from "./sign-in-button";

/** The signed-out screen of the canvas (`Login`): header, character with her bubble, card. */
export function SignInPage({
  locale,
  mode,
  artAvailable,
  errorKey,
}: {
  locale: Locale;
  mode: Mode;
  artAvailable: boolean;
  errorKey: SignInErrorKey;
}) {
  // Kept here so the character changes with the dark switch, without a reload.
  const [current, setCurrent] = useState<Mode>(mode);
  useEffect(() => setCurrent(mode), [mode]);
  const t = (key: string) => translate(locale, key);

  return (
    <div className="signin-screen">
      <header className="signin-header">
        <span className="signin-brand">
          <span className="mw-logo">
            <Mascot
              key={current}
              artKey="logo"
              size="small"
              alt=""
              available={artAvailable}
              mode={current}
            />
          </span>
          <span className="mw-brand-name">{t("app.name")}</span>
        </span>
        <span className="signin-spacer" />
        <span className="signin-chip">
          <span className="signin-dot" aria-hidden="true" />
          {t("signin.signed_out")}
        </span>
        <LocaleSwitch locale={locale} />
        <DarkSwitch
          locale={locale}
          mode={mode}
          skin={DEFAULT_SKIN}
          signedOut
          onToggle={setCurrent}
        />
      </header>
      <div className="signin-body">
        <div className="signin-stage">
          <div className="signin-halo" aria-hidden="true" />
          <div className="signin-figure">
            <Mascot
              key={current}
              artKey="dress-full"
              size="large"
              alt={t("companion.art_alt")}
              available={artAvailable}
              mode={current}
            />
          </div>
          <p className="signin-bubble">{t("signin.bubble")}</p>
        </div>
        <main className="signin-main">
          <section className="signin-card">
            <h1>{t("signin.title")}</h1>
            <p className="signin-intro">{t("signin.intro")}</p>
            {errorKey ? (
              <p className="signin-error" role="alert">
                {t(errorKey)}
              </p>
            ) : null}
            <SignInButton label={t("signin.google")} />
          </section>
        </main>
      </div>
    </div>
  );
}
