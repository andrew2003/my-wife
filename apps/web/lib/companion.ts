import { RemarkResponseSchema } from "@my-wife/contracts";
import type { Locale } from "./i18n";
import type { Skin } from "./theme";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The dashboard has its own character, the focus session must stay quiet and the timetable and
 * budget sheet artboards draw no companion.
 */
const NO_PANEL_ROUTES: readonly string[] = [
  "/",
  "/monitor",
  "/schedule/focus",
  "/schedule/timetable",
  "/budget/sheet",
];

export function showsCompanion(pathname: string): boolean {
  return !NO_PANEL_ROUTES.some(
    (route) => pathname === route || (route !== "/" && pathname.startsWith(`${route}/`)),
  );
}

/**
 * Screen key for the remark cache: the static path segments joined with a dash. A dynamic
 * segment (an id) is dropped so every receipt page shares one remark per day.
 */
export function remarkScreen(pathname: string): string {
  const parts = pathname
    .split("/")
    .filter((p) => /^[a-z][a-z-]*$/.test(p))
    .slice(0, 3);
  return parts.length === 0 ? "home" : parts.join("-");
}

/**
 * Screens whose bubble is one fixed sentence from the locale files, not a generated remark
 * (decision Q-M, MW-287). Settings is a screen of fixed wording, so it never calls `ai`.
 */
const FIXED_REMARK_KEYS: Readonly<Record<string, string>> = { settings: "settings.companion" };

/** Locale key of the fixed bubble sentence of a screen, or null when `ai` writes the remark. */
export function fixedRemarkKey(screen: string): string | null {
  return FIXED_REMARK_KEYS[screen] ?? null;
}

export type RemarkResult =
  { status: "ready"; text: string; source: "model" | "fallback" } | { status: "error" };

/**
 * Asks `ai` for the remark of a screen. The service answers from its daily cache, so this is
 * cheap to repeat. Facts are the numbers the screen computed from its own routes, never page text.
 */
export async function loadRemark(
  screen: string,
  locale: Locale,
  doFetch: FetchLike = fetch,
  facts: Record<string, string | number> = {},
): Promise<RemarkResult> {
  try {
    const res = await doFetch("/api/ai/remarks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ screen, facts, locale }),
    });
    if (!res.ok) return { status: "error" };
    const parsed = RemarkResponseSchema.safeParse(await res.json());
    return parsed.success ? { status: "ready", ...parsed.data.data } : { status: "error" };
  } catch {
    return { status: "error" };
  }
}

const FULL_FIGURE: Record<Skin, string> = {
  navy: "dress-full",
  hanfu: "hanfu-full",
  silver: "silver-full",
  street: "street-full",
};

/** Art key of the full-length figure of the active skin (the dark file is chosen by mode). */
export function companionArtKey(skin: Skin): string {
  return FULL_FIGURE[skin];
}
