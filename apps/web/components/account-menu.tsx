"use client";

import { useEffect, useRef, useState } from "react";
import { accountInitial, signOut } from "../lib/account";
import { translate, type Locale } from "../lib/i18n";
import type { CurrentUser } from "../lib/session";

export type SignOutState = "idle" | "busy" | "failed";

/** The open menu: the email, a link to the account settings, Admin (admins only) and sign out. */
export function AccountMenuPanel({
  locale,
  user,
  signOutState,
  onSignOut,
}: {
  locale: Locale;
  user: Pick<CurrentUser, "email" | "role">;
  signOutState: SignOutState;
  onSignOut: () => void;
}) {
  return (
    <div className="mw-account-panel" role="menu">
      <div className="mw-account-head">
        <span className="mw-avatar" aria-hidden="true">
          {accountInitial(user.email)}
        </span>
        <span className="mw-account-email">{user.email}</span>
      </div>
      <a className="mw-menu-row mw-menu-soft" role="menuitem" href="/settings">
        {translate(locale, "topbar.account_settings")}
      </a>
      {user.role === "admin" ? (
        <a className="mw-menu-row mw-menu-soft" role="menuitem" href="/admin">
          {translate(locale, "nav.admin")}
        </a>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className="mw-menu-row mw-menu-outline"
        aria-busy={signOutState === "busy" ? true : undefined}
        disabled={signOutState === "busy"}
        onClick={onSignOut}
      >
        {translate(locale, signOutState === "busy" ? "topbar.signing_out" : "topbar.sign_out")}
      </button>
      {signOutState === "failed" ? (
        <p className="mw-menu-error" role="alert">
          {translate(locale, "topbar.sign_out_failed")}
        </p>
      ) : null}
    </div>
  );
}

/** Avatar button with the menu; closes on Escape and on a click outside. */
export function AccountMenu({ locale, user }: { locale: Locale; user: CurrentUser }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<SignOutState>("idle");
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  const onSignOut = async () => {
    setState("busy");
    if (await signOut()) {
      // The root layout shows the sign-in page once the cookie is gone.
      window.location.assign("/");
    } else {
      setState("failed");
    }
  };

  return (
    <div className="mw-account" ref={root}>
      <button
        type="button"
        className="mw-avatar-button"
        aria-label={translate(locale, "topbar.account")}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen(!open)}
      >
        {accountInitial(user.email)}
        <span className="mw-avatar-dot" aria-hidden="true" />
      </button>
      {open ? (
        <AccountMenuPanel
          locale={locale}
          user={user}
          signOutState={state}
          onSignOut={() => void onSignOut()}
        />
      ) : null}
    </div>
  );
}
