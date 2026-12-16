"use client";

import { useEffect, useState } from "react";
import { artUrl, type ArtMode, type ArtSize } from "../lib/art-url";

/** Original wave motif with initials; stands in whenever there is no private art. */
export function FallbackArt({ initials, label }: { initials?: string; label?: string }) {
  return (
    <svg
      className="fallback-art"
      viewBox="0 0 120 120"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle cx="60" cy="60" r="58" fill="var(--mw-color-primary)" />
      <path
        d="M8 78 C28 58 44 98 64 78 S100 58 112 74 L112 96 A58 58 0 0 1 8 96 Z"
        fill="var(--mw-color-accent)"
        opacity="0.85"
      />
      <path d="M60 34 C52 44 52 52 60 56 C68 52 68 44 60 34 Z" fill="var(--mw-color-on-primary)" />
      {initials ? (
        <text x="60" y="112" textAnchor="middle" fontSize="16" fill="var(--mw-color-on-primary)">
          {initials}
        </text>
      ) : null}
    </svg>
  );
}

/** The site mode (data-mode, or the system setting when none is set), never the OS alone. */
export function useSiteMode(): ArtMode {
  const [mode, setMode] = useState<ArtMode>("light");
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const read = () => {
      const set = document.documentElement.dataset.mode;
      setMode(set === "dark" || (set !== "light" && media.matches) ? "dark" : "light");
    };
    read();
    media.addEventListener("change", read);
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-mode"],
    });
    return () => {
      media.removeEventListener("change", read);
      observer.disconnect();
    };
  }, []);
  return mode;
}

interface MascotProps {
  artKey: string;
  size: ArtSize;
  alt: string;
  /** False when no private art directory is configured. */
  available: boolean;
  initials?: string;
  /** Resolved site mode; the dark file is requested directly. Read from the page when unset. */
  mode?: ArtMode;
}

/** The picture, or the fallback when the file is missing or failed to load. */
export function MascotView({
  artKey,
  size,
  alt,
  available,
  initials,
  mode = "light",
  failed,
  onError,
}: MascotProps & { failed: boolean; onError?: () => void }) {
  if (!available || failed) return <FallbackArt label={alt} {...(initials ? { initials } : {})} />;
  return (
    <img
      className="mascot-art"
      src={artUrl(artKey, size, mode)}
      alt={alt}
      loading="lazy"
      onError={onError}
    />
  );
}

/**
 * Art by key, size and the site mode (not the OS setting): the dark file is requested
 * directly. Without art, or when the file does not load (for example a
 * key with no file in the art directory), the original fallback is drawn.
 */
export function Mascot(props: MascotProps) {
  const [failed, setFailed] = useState(false);
  const siteMode = useSiteMode();
  return (
    <MascotView
      {...props}
      mode={props.mode ?? siteMode}
      failed={failed}
      onError={() => setFailed(true)}
    />
  );
}
