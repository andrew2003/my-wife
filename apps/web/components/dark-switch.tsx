"use client";

import { useEffect, useState } from "react";
import { appearanceCookies, modeCookie, saveMode, toggledMode } from "../lib/appearance";
import { translate, type Locale } from "../lib/i18n";
import { DEFAULT_SKIN, type Mode, type Skin } from "../lib/theme";

/**
 * Round light/dark switch. Sets the mode on the page at once, then saves it to the cookies
 * (read by the layout on the next request) and to the profile.
 */
export function DarkSwitch({
  locale,
  mode,
  skin,
  signedOut = false,
  onToggle,
}: {
  locale: Locale;
  mode: Mode;
  skin: Skin;
  /** Without a session only the mode cookie is written, and the icon stays the moon. */
  signedOut?: boolean;
  onToggle?: (mode: Mode) => void;
}) {
  const [current, setCurrent] = useState<Mode>(mode);
  const [deviceDark, setDeviceDark] = useState(false);

  useEffect(() => setCurrent(mode), [mode]);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    setDeviceDark(query.matches);
    const onChange = () => setDeviceDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const dark = current === "dark" || (current === "system" && deviceDark);

  const onClick = () => {
    const next = toggledMode(current, deviceDark);
    setCurrent(next);
    document.documentElement.dataset.mode = next;
    onToggle?.(next);
    const secure = window.location.protocol === "https:";
    if (signedOut) {
      document.cookie = modeCookie(next, secure);
      return;
    }
    for (const cookie of appearanceCookies({ skin: skin ?? DEFAULT_SKIN, mode: next }, secure)) {
      document.cookie = cookie;
    }
    // A failed profile save is tolerated: the cookie above keeps the choice on this device.
    void saveMode(next);
  };

  return (
    <button
      type="button"
      className="mw-icon-button"
      aria-label={translate(locale, "topbar.dark_switch")}
      aria-pressed={dark}
      onClick={onClick}
    >
      {dark && !signedOut ? (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      ) : (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </svg>
      )}
    </button>
  );
}
