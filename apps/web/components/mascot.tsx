"use client";

import { useState } from "react";
import { artUrl, type ArtSize } from "../lib/art-url";
import type { Mode } from "../lib/theme";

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

interface MascotProps {
  artKey: string;
  size: ArtSize;
  alt: string;
  /** False when no private art directory is configured. */
  available: boolean;
  initials?: string;
  /**
   * Site mode known on the server. `light` or `dark` renders one image of that mode; `system`
   * (the default) renders a picture whose prefers-color-scheme source picks the dark file.
   */
  mode?: Mode;
}

/** The picture, or the fallback when the file is missing or failed to load. */
export function MascotView({
  artKey,
  size,
  alt,
  available,
  initials,
  mode = "system",
  failed,
  onError,
}: MascotProps & { failed: boolean; onError?: () => void }) {
  if (!available || failed) return <FallbackArt label={alt} {...(initials ? { initials } : {})} />;
  const image = (src: string) => (
    <img className="mascot-art" src={src} alt={alt} loading="lazy" onError={onError} />
  );
  if (mode !== "system") return image(artUrl(artKey, size, mode));
  return (
    <picture>
      <source media="(prefers-color-scheme: dark)" srcSet={artUrl(artKey, size, "dark")} />
      {image(artUrl(artKey, size))}
    </picture>
  );
}

/**
 * Art by key, size and mode. In system mode a picture element lets prefers-color-scheme pick
 * the dark file with no script and no flash; with an explicit mode one image is rendered.
 * Without art, or when the file does not load (for example a key with no file in the art
 * directory), the original fallback is drawn.
 */
export function Mascot(props: MascotProps) {
  const [failed, setFailed] = useState(false);
  return <MascotView {...props} failed={failed} onError={() => setFailed(true)} />;
}
