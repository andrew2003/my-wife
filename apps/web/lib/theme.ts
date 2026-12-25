/**
 * The single source of design tokens. `app/tokens.css` is generated from this
 * table (see `generateTokensCss`), and a test keeps the two in sync. Hex colors
 * are allowed only in this file and in the generated stylesheet.
 */
import { SkinSchema, ThemeModeSchema } from "@my-wife/contracts";

export const SKINS = SkinSchema.options;
export const MODES = ThemeModeSchema.options;
export type Skin = (typeof SKINS)[number];
export type Mode = (typeof MODES)[number];
export type ResolvedMode = Exclude<Mode, "system">;

export const SKIN_COOKIE = "mw_skin";
export const MODE_COOKIE = "mw_mode";
export const DEFAULT_SKIN: Skin = "navy";
export const DEFAULT_MODE: Mode = "system";

export function parseSkin(value: string | undefined): Skin {
  return SKINS.find((skin) => skin === value) ?? DEFAULT_SKIN;
}

export function parseMode(value: string | undefined): Mode {
  return MODES.find((mode) => mode === value) ?? DEFAULT_MODE;
}

interface Palette {
  bg: string;
  surface: string;
  text: string;
  muted: string;
  border: string;
  primary: string;
  onPrimary: string;
  accent: string;
  onAccent: string;
  focus: string;
  /** Ink of links, counts and actions that carry the accent. */
  accentText: string;
  danger: string;
  success: string;
  warning: string;
  /** Translucent top bar background. */
  bar: string;
  /** Background of small round controls on the bar. */
  chip: string;
  /** Canvas hairline for decorative card and panel borders; controls use `border`. */
  line: string;
  /** Soft tint for menu rows and quiet panels. */
  soft: string;
  ok: string;
  okBg: string;
  okInk: string;
  /** Late and delete ink of the canvas (the delete button of a command). */
  lateInk: string;
  /** Background of late and unknown rows and chips. */
  lateBg: string;
  /** Empty part of a progress bar. */
  track: string;
  /** The knob of a switch: white in both modes. */
  knob: string;
  /** Page background gradient of the canvas; `bg` stays the flat fallback for contrast. */
  bgImage: string;
  /** Hero gradient behind the speech bubble and hero cards (text on it is white). */
  hero: string;
  onHero: string;
  /** Soft glow behind the companion figure. */
  halo: string;
  /** Dashboard speech bubble surface and its text. */
  bubble: string;
  bubbleInk: string;
}

/** Brand gold is decorative only: it fails contrast on light surfaces. */
const GOLD = "#C9A45C";

/** The reward card of the faults tab: opaque gold in light mode (the dark override is in budget.css). */
const GOLD_BG = "#FBF5E8";
const GOLD_INK = "#6E5322";

const LIGHT_BASE = {
  text: "#0B0B10",
  muted: "#4A5068",
  border: "#6B7390",
  surface: "#FFFFFF",
  onPrimary: "#FFFFFF",
  onAccent: "#FFFFFF",
  focus: "#2F5BB7",
  danger: "#B3261E",
  success: "#1B6E3A",
  warning: "#8A5A00",
  bar: "rgb(255 255 255 / 0.72)",
  chip: "rgb(255 255 255 / 0.9)",
  line: "rgb(22 32 74 / 0.12)",
  ok: "#1E9E6A",
  okBg: "#E7F6EE",
  okInk: "#17694A",
  lateInk: "#9A3D0B",
  lateBg: "#FFF0E6",
  track: "#E3E8F4",
  knob: "#FFFFFF",
};

const DARK_BASE = {
  text: "#F2F4FB",
  muted: "#B8BED6",
  border: "#8089B0",
  onPrimary: "#0B0B10",
  onAccent: "#0B0B10",
  focus: "#9CC3F0",
  danger: "#FF9A90",
  success: "#7FD99A",
  warning: "#F2C14E",
  bar: "rgb(5 7 15 / 0.6)",
  chip: "rgb(18 26 58 / 0.8)",
  line: "rgb(143 208 245 / 0.16)",
  ok: "#2DBE82",
  okBg: "rgb(52 199 137 / 0.16)",
  okInk: "#7FE0B4",
  lateInk: "#FFB38A",
  lateBg: "rgba(255,140,80,0.16)",
  track: "#1E2754",
  knob: "#FFFFFF",
};

const BASE_PALETTES: Record<
  Skin,
  Record<ResolvedMode, Omit<Palette, "hero" | "onHero" | "halo" | "bubble" | "bubbleInk">>
> = {
  navy: {
    light: {
      ...LIGHT_BASE,
      bg: "#F4F6FC",
      primary: "#16204A",
      accent: "#2F5BB7",
      accentText: "#16204A",
      soft: "#EEF3FC",
      bgImage: "linear-gradient(160deg, #FFFFFF 0%, #F3F6FC 55%, #E6EFFA 100%)",
    },
    dark: {
      ...DARK_BASE,
      bg: "#0B1230",
      surface: "#141D44",
      primary: "#6FB6E8",
      accent: "#6FB6E8",
      accentText: "#8FD0F5",
      soft: "#1A2450",
      bgImage: "radial-gradient(90% 80% at 50% 55%, #1B2A63 0%, #0B1029 50%, #05070F 100%)",
    },
  },
  hanfu: {
    light: {
      ...LIGHT_BASE,
      bg: "#F8F6F1",
      primary: "#27407F",
      accent: "#3F63B5",
      accentText: "#27407F",
      soft: "#EAF2FB",
      bgImage: "linear-gradient(160deg, #FFFFFF 0%, #F4F8FD 50%, #DDEAF8 100%)",
    },
    dark: {
      ...DARK_BASE,
      track: "#1F2B5A",
      bg: "#0F1A3A",
      surface: "#18254D",
      primary: "#9CC3F0",
      accent: "#9CC3F0",
      accentText: "#B8D6F7",
      soft: "#1B2854",
      bgImage: "radial-gradient(90% 80% at 50% 55%, #213570 0%, #0B1029 50%, #05070F 100%)",
    },
  },
  silver: {
    light: {
      ...LIGHT_BASE,
      bg: "#F3F4F8",
      primary: "#3443B8",
      accent: "#4C5BCB",
      accentText: "#2A368F",
      soft: "#EEF0FF",
      bgImage: "linear-gradient(160deg, #FFFFFF 0%, #F3F4FF 50%, #E3E6FF 100%)",
    },
    dark: {
      ...DARK_BASE,
      track: "#1F2766",
      bg: "#12142B",
      surface: "#1C1F3D",
      primary: "#A3ADFF",
      accent: "#A3ADFF",
      accentText: "#B9C1FF",
      soft: "#1B2260",
      bgImage: "radial-gradient(90% 80% at 50% 55%, #232B7A 0%, #0C0F30 50%, #05061A 100%)",
    },
  },
  street: {
    light: {
      ...LIGHT_BASE,
      bg: "#F2F2F4",
      primary: "#0B0B10",
      accent: "#2F54EB",
      accentText: "#0B0B10",
      soft: "#EEF1FB",
      bgImage: "linear-gradient(160deg, #FFFFFF 0%, #F5F6FA 50%, #E6EAFB 100%)",
    },
    dark: {
      ...DARK_BASE,
      track: "#20243A",
      bg: "#0B0B10",
      surface: "#17171F",
      primary: "#FFFFFF",
      accent: "#7B93FF",
      accentText: "#9DB1FF",
      soft: "#171A2A",
      bgImage: "radial-gradient(90% 80% at 50% 55%, #172152 0%, #08090F 55%, #000000 100%)",
    },
  },
};

/** Values shared by every skin and mode. */
const STATIC_TOKENS: Record<string, string> = {
  "--mw-color-gold": GOLD,
  "--mw-gold-bg": GOLD_BG,
  "--mw-gold-ink": GOLD_INK,
  // Amber week chip of the Routines artboard, the same in both modes. The fill stays pale in dark
  // mode, so its label keeps the dark gold ink: `--mw-gold-ink` turns light there.
  "--mw-mark-late": "#F3D9A0",
  "--mw-mark-late-ink": GOLD_INK,
  "--mw-radius-card": "24px",
  "--mw-radius-control": "999px",
  "--mw-space-1": "4px",
  "--mw-space-2": "8px",
  "--mw-space-3": "12px",
  "--mw-space-4": "16px",
  "--mw-space-6": "24px",
  "--mw-space-8": "32px",
  "--mw-shadow-card": "0 2px 12px rgb(11 11 16 / 0.12)",
  "--mw-motion-fast": "120ms",
  "--mw-motion-base": "200ms",
  "--mw-layout-max": "72rem",
  "--mw-touch-min": "44px",
  "--mw-font-ui": '"Be Vietnam Pro", system-ui, sans-serif',
  "--mw-font-title": '"Playfair Display", Georgia, serif',
};

const g = (a: string, b: string) => `linear-gradient(135deg, ${a} 0%, ${b} 100%)`;
const glow = (rgb: string, alpha: number) =>
  `radial-gradient(circle, rgba(${rgb},${alpha}) 0%, rgba(${rgb},0) 68%)`;

/** Hero gradient and halo per skin and mode (canvas values). */
const HERO_HALO: Record<Skin, Record<ResolvedMode, { hero: string; halo: string }>> = {
  navy: {
    light: { hero: g("#16204A", "#2F5BB7"), halo: glow("111,182,232", 0.42) },
    dark: { hero: g("#121A3A", "#24367C"), halo: glow("111,182,232", 0.3) },
  },
  hanfu: {
    light: { hero: g("#27407F", "#4F7FC4"), halo: glow("127,166,220", 0.42) },
    dark: { hero: g("#15214A", "#2E4C8F"), halo: glow("127,166,220", 0.42) },
  },
  silver: {
    light: { hero: g("#2A368F", "#5565E6"), halo: glow("124,140,248", 0.38) },
    dark: { hero: g("#141A4A", "#2E3AA6"), halo: glow("124,140,248", 0.38) },
  },
  street: {
    light: { hero: g("#0B0B10", "#2F54EB"), halo: glow("47,84,235", 0.26) },
    dark: { hero: g("#000000", "#1E3BB8"), halo: glow("47,84,235", 0.26) },
  },
};

/** Dashboard bubble colours from the canvas: white in light mode, deep navy in dark mode. */
const BUBBLE: Record<ResolvedMode, { bubble: string; bubbleInk: string }> = {
  light: { bubble: "#FFFFFF", bubbleInk: "#0B0B10" },
  dark: { bubble: "#141C40", bubbleInk: "#F4F6FF" },
};

export const PALETTES = Object.fromEntries(
  SKINS.map((skin) => [
    skin,
    Object.fromEntries(
      (["light", "dark"] as const).map((mode) => [
        mode,
        {
          ...BASE_PALETTES[skin][mode],
          onHero: "#FFFFFF",
          ...HERO_HALO[skin][mode],
          ...BUBBLE[mode],
        },
      ]),
    ),
  ]),
) as Record<Skin, Record<ResolvedMode, Palette>>;

const COLOR_VARS: Record<keyof Palette, string> = {
  bg: "--mw-color-bg",
  surface: "--mw-color-surface",
  text: "--mw-color-text",
  muted: "--mw-color-muted",
  border: "--mw-color-border",
  primary: "--mw-color-primary",
  onPrimary: "--mw-color-on-primary",
  accent: "--mw-color-accent",
  onAccent: "--mw-color-on-accent",
  focus: "--mw-color-focus",
  accentText: "--mw-color-accent-text",
  danger: "--mw-color-danger",
  success: "--mw-color-success",
  warning: "--mw-color-warning",
  bar: "--mw-color-bar",
  chip: "--mw-color-chip",
  line: "--mw-color-line",
  soft: "--mw-color-soft",
  ok: "--mw-color-ok",
  okBg: "--mw-color-ok-bg",
  okInk: "--mw-color-ok-ink",
  lateInk: "--mw-late-ink",
  lateBg: "--mw-late-bg",
  track: "--mw-track",
  knob: "--mw-color-knob",
  bgImage: "--mw-bg-image",
  hero: "--mw-hero",
  onHero: "--mw-color-on-hero",
  halo: "--mw-halo",
  bubble: "--mw-bubble",
  bubbleInk: "--mw-bubble-ink",
};

export interface ContrastPair {
  name: string;
  foreground: string;
  background: string;
  minimum: number;
}

/** Every text, control boundary and focus pair that must meet WCAG AA. */
export function requiredPairs(skin: Skin, mode: ResolvedMode): ContrastPair[] {
  const p = PALETTES[skin][mode];
  const text = 4.5;
  const nonText = 3;
  return [
    { name: "text on bg", foreground: p.text, background: p.bg, minimum: text },
    { name: "text on surface", foreground: p.text, background: p.surface, minimum: text },
    { name: "muted on bg", foreground: p.muted, background: p.bg, minimum: text },
    { name: "muted on surface", foreground: p.muted, background: p.surface, minimum: text },
    {
      name: "on-primary on primary",
      foreground: p.onPrimary,
      background: p.primary,
      minimum: text,
    },
    { name: "on-accent on accent", foreground: p.onAccent, background: p.accent, minimum: text },
    { name: "primary text on bg", foreground: p.primary, background: p.bg, minimum: text },
    {
      name: "primary text on surface",
      foreground: p.primary,
      background: p.surface,
      minimum: text,
    },
    {
      name: "accent control on surface",
      foreground: p.accent,
      background: p.surface,
      minimum: nonText,
    },
    { name: "primary control on bg", foreground: p.primary, background: p.bg, minimum: nonText },
    { name: "accent control on bg", foreground: p.accent, background: p.bg, minimum: nonText },
    { name: "border on bg", foreground: p.border, background: p.bg, minimum: nonText },
    { name: "border on surface", foreground: p.border, background: p.surface, minimum: nonText },
    { name: "focus ring on bg", foreground: p.focus, background: p.bg, minimum: nonText },
    { name: "focus ring on surface", foreground: p.focus, background: p.surface, minimum: nonText },
    { name: "danger on surface", foreground: p.danger, background: p.surface, minimum: text },
    { name: "danger on bg", foreground: p.danger, background: p.bg, minimum: text },
    { name: "success on surface", foreground: p.success, background: p.surface, minimum: text },
    { name: "success on bg", foreground: p.success, background: p.bg, minimum: text },
    { name: "warning on surface", foreground: p.warning, background: p.surface, minimum: text },
    { name: "warning on bg", foreground: p.warning, background: p.bg, minimum: text },
  ];
}

function channel(value: number): number {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return (
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  );
}

/** WCAG 2.x contrast ratio of two `#RRGGBB` colors. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Browser chrome colors for `viewport.themeColor`. */
export function themeColors(skin: Skin): { light: string; dark: string } {
  return { light: PALETTES[skin].light.bg, dark: PALETTES[skin].dark.bg };
}

function declarations(palette: Palette, indent: string): string {
  return (Object.keys(COLOR_VARS) as (keyof Palette)[])
    .map((key) => `${indent}${COLOR_VARS[key]}: ${palette[key]};`)
    .join("\n");
}

/** The stylesheet written to `app/tokens.css`. */
export function generateTokensCss(): string {
  const blocks: string[] = [
    "/* Generated from lib/theme.ts by `pnpm --filter @my-wife/web tokens`. Do not edit. */",
    `:root {\n${Object.entries(STATIC_TOKENS)
      .map(([k, v]) => `  ${k}: ${v};`)
      .join("\n")}\n  color-scheme: light dark;\n}`,
  ];
  // Light is the base for every skin; the default skin also covers a missing attribute.
  blocks.push(
    `:root,\n${SKINS.map((s) => `[data-skin="${s}"]`).join(",\n")} {\n  color-scheme: light;\n}`,
  );
  blocks.push(`:root {\n${declarations(PALETTES[DEFAULT_SKIN].light, "  ")}\n}`);
  for (const skin of SKINS) {
    blocks.push(`[data-skin="${skin}"] {\n${declarations(PALETTES[skin].light, "  ")}\n}`);
  }
  // System mode: no data-mode attribute, so the media query decides.
  blocks.push(
    `@media (prefers-color-scheme: dark) {\n  :root:not([data-mode]) {\n    color-scheme: dark;\n${declarations(PALETTES[DEFAULT_SKIN].dark, "    ")}\n  }\n${SKINS.map(
      (skin) =>
        `  [data-skin="${skin}"]:not([data-mode]) {\n    color-scheme: dark;\n${declarations(PALETTES[skin].dark, "    ")}\n  }`,
    ).join("\n")}\n}`,
  );
  for (const skin of SKINS) {
    blocks.push(
      `[data-skin="${skin}"][data-mode="dark"] {\n  color-scheme: dark;\n${declarations(PALETTES[skin].dark, "  ")}\n}`,
    );
  }
  blocks.push(
    `:root[data-mode="dark"]:not([data-skin]) {\n  color-scheme: dark;\n${declarations(PALETTES[DEFAULT_SKIN].dark, "  ")}\n}`,
  );
  blocks.push(
    "@media (prefers-reduced-motion: reduce) {\n  :root {\n    --mw-motion-fast: 0ms;\n    --mw-motion-base: 0ms;\n  }\n}",
  );
  return `${blocks.join("\n\n")}\n`;
}
