import { GetSettingsResponseSchema } from "@my-wife/contracts";
import {
  DEFAULT_MODE,
  DEFAULT_SKIN,
  MODE_COOKIE,
  SKIN_COOKIE,
  parseMode,
  parseSkin,
  type Mode,
  type Skin,
} from "./theme";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface Appearance {
  skin: Skin;
  mode: Mode;
}

/** Settings keys from spec 02-defaults; the profile mirror of the two cookies. */
export const APPEARANCE_KEYS = { skin: "appearance.skin", mode: "appearance.mode" } as const;

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

const cookieTail = (secure: boolean) =>
  `; path=/; max-age=${ONE_YEAR_SECONDS}; samesite=lax${secure ? "; secure" : ""}`;

/** The mode cookie alone: the signed-out switch must not touch the stored skin. */
export function modeCookie(mode: Mode, secure: boolean): string {
  return `${MODE_COOKIE}=${mode}${cookieTail(secure)}`;
}

/** Cookie strings the client control writes (not HttpOnly; the server reads them per request). */
export function appearanceCookies(value: Appearance, secure: boolean): [string, string] {
  return [`${SKIN_COOKIE}=${value.skin}${cookieTail(secure)}`, modeCookie(value.mode, secure)];
}

export type AppearanceResult = { status: "ready"; appearance: Appearance } | { status: "error" };

/** Reads the profile copy; unknown values fall back to the defaults. */
export async function loadAppearance(doFetch: FetchLike = fetch): Promise<AppearanceResult> {
  try {
    const res = await doFetch("/api/settings", { cache: "no-store" });
    if (!res.ok) return { status: "error" };
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.ok) return { status: "error" };
    const values = parsed.data.data.values;
    const skin = values[APPEARANCE_KEYS.skin];
    const mode = values[APPEARANCE_KEYS.mode];
    return {
      status: "ready",
      appearance: {
        skin: typeof skin === "string" ? parseSkin(skin) : DEFAULT_SKIN,
        mode: typeof mode === "string" ? parseMode(mode) : DEFAULT_MODE,
      },
    };
  } catch {
    return { status: "error" };
  }
}

/** Mirrors skin and mode to the profile; true only when both writes succeeded. */
export async function saveAppearance(
  value: Appearance,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  try {
    for (const name of ["skin", "mode"] as const) {
      const res = await doFetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: APPEARANCE_KEYS[name], value: value[name] }),
      });
      if (!res.ok) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The next stored mode for the dark switch; `system` flips from what the device shows now. */
export function toggledMode(mode: Mode, systemIsDark: boolean): "light" | "dark" {
  if (mode === "system") return systemIsDark ? "light" : "dark";
  return mode === "dark" ? "light" : "dark";
}

/** Saves only the mode (the dark switch in the top bar); true when the write succeeded. */
export async function saveMode(mode: Mode, doFetch: FetchLike = fetch): Promise<boolean> {
  try {
    const res = await doFetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: APPEARANCE_KEYS.mode, value: mode }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
