"use client";

import { useEffect, useState, type MouseEvent } from "react";

const START_URL = "/api/auth/google";

export function SignInButtonView({
  busy,
  label,
  onClick,
}: {
  busy: boolean;
  label: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <a
      className="signin-button"
      href={START_URL}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={onClick}
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="M3 8l9 6 9-6" />
      </svg>
      {label}
    </a>
  );
}

/** The one action of the sign-in card: a full-page navigation that cannot be repeated. */
export function SignInButton({ label }: { label: string }) {
  const [busy, setBusy] = useState(false);

  // Coming back with the browser's Back button can restore the busy page from its cache.
  useEffect(() => {
    const reset = () => setBusy(false);
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // A modified click opens another tab and leaves this page as it was.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (busy) event.preventDefault();
    else setBusy(true);
  };

  return <SignInButtonView busy={busy} label={label} onClick={onClick} />;
}
