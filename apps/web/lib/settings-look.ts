import {
  SETTINGS,
  UpdateSettingResponseSchema,
  type ExpressionMap,
  type ExpressionSet,
  type PersonaList,
  type PersonaTerm,
  type Skin,
} from "@my-wife/contracts";
import { type Locale } from "./i18n";
import { defaultPersonaSettings, PERSONA_KEYS, type PersonaField } from "./persona";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The nine sections of the settings menu, in canvas order. The open one is in the URL. */
export const SETTINGS_SECTIONS = [
  "look",
  "expr",
  "cmd",
  "time",
  "contract",
  "model",
  "memory",
  "channels",
  "privacy",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export function parseSection(value: string | undefined | null): SettingsSection {
  return SETTINGS_SECTIONS.find((s) => s === value) ?? "look";
}

/** Limits of a form of address (PersonaTermSchema and PersonaListSchema). */
export const PERSONA_TERM_MAX_LENGTH = 40;
export const PERSONA_TERMS_MAX = 30;

/** Settings keys this screen reads and writes. */
export const LOOK_KEYS = [
  "appearance.skin",
  "persona.address_user",
  "persona.self_reference",
  "persona.wife_label",
  "ai.persona_strictness",
  "appearance.expression_set",
  "appearance.expression_map",
] as const;
export type LookKey = (typeof LOOK_KEYS)[number];

export interface LookSettings {
  skin: Skin;
  persona: Record<PersonaField, PersonaList>;
  strictness: number;
  expressionSet: ExpressionSet;
  expressionMap: ExpressionMap;
}

/** What is shown now, and what the server last confirmed. */
export interface LookModel {
  current: LookSettings;
  saved: LookSettings;
}

/** Parses each value with the schema of its key; a missing or invalid value takes the default. */
export function parseLookValues(values: Record<string, unknown>): LookSettings {
  const skin = SETTINGS["appearance.skin"].schema.safeParse(values["appearance.skin"]);
  const strictness = SETTINGS["ai.persona_strictness"].schema.safeParse(
    values["ai.persona_strictness"],
  );
  const set = SETTINGS["appearance.expression_set"].schema.safeParse(
    values["appearance.expression_set"],
  );
  const map = SETTINGS["appearance.expression_map"].schema.safeParse(
    values["appearance.expression_map"],
  );
  const fallbackTerms = defaultPersonaSettings();
  const persona = {} as Record<PersonaField, PersonaList>;
  for (const { field, key } of PERSONA_KEYS) {
    const list = SETTINGS[key].schema.safeParse(values[key]);
    // Both locales empty is the registry default: the locale files supply the terms.
    persona[field] =
      list.success && (list.data.vi.length > 0 || list.data.en.length > 0)
        ? list.data
        : fallbackTerms[field];
  }
  return {
    skin: skin.success ? skin.data : SETTINGS["appearance.skin"].default,
    persona,
    strictness: strictness.success ? strictness.data : SETTINGS["ai.persona_strictness"].default,
    expressionSet: set.success ? set.data : SETTINGS["appearance.expression_set"].default,
    expressionMap: map.success ? map.data : { ...SETTINGS["appearance.expression_map"].default },
  };
}

/**
 * The term list after an add (`index` -1) or an edit. Text is trimmed; an empty or too long
 * text, or a 31st term, is refused (null). A new term is on; an edited one keeps its state.
 */
export function commitTerm(
  list: readonly PersonaTerm[],
  index: number,
  text: string,
): PersonaTerm[] | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > PERSONA_TERM_MAX_LENGTH) return null;
  if (index < 0) {
    if (list.length >= PERSONA_TERMS_MAX) return null;
    return [...list, { text: trimmed, enabled: true }];
  }
  return list.map((term, i) => (i === index ? { ...term, text: trimmed } : term));
}

/** Both locale arrays stay; only the current locale's array is replaced. */
export function withTerms(list: PersonaList, locale: Locale, terms: PersonaTerm[]): PersonaList {
  return { ...list, [locale]: terms };
}

/** Locale keys of the five strictness names, level 1 to 5. */
export const LOOK_STRICTNESS_NAMES: readonly string[] = [1, 2, 3, 4, 5].map(
  (n) => `settings.strict.name.${n}`,
);

export type LookChange =
  | { key: "appearance.skin"; value: Skin }
  | { key: `persona.${PersonaField}`; value: PersonaList }
  | { key: "ai.persona_strictness"; value: number }
  | { key: "appearance.expression_set"; value: ExpressionSet }
  | { key: "appearance.expression_map"; value: ExpressionMap };

/** One card per group of keys: a failed save shows its alert line under that card heading. */
export const LOOK_CARDS = ["skin", "persona", "strictness", "expressions"] as const;
export type LookCard = (typeof LOOK_CARDS)[number];

export function cardOf(key: LookKey): LookCard {
  if (key === "appearance.skin") return "skin";
  if (key === "ai.persona_strictness") return "strictness";
  if (key.startsWith("persona.")) return "persona";
  return "expressions";
}

function put(settings: LookSettings, change: LookChange): LookSettings {
  switch (change.key) {
    case "appearance.skin":
      return { ...settings, skin: change.value };
    case "ai.persona_strictness":
      return { ...settings, strictness: change.value };
    case "appearance.expression_set":
      return { ...settings, expressionSet: change.value };
    case "appearance.expression_map":
      return { ...settings, expressionMap: change.value };
    default: {
      const field = change.key.slice("persona.".length) as PersonaField;
      return { ...settings, persona: { ...settings.persona, [field]: change.value } };
    }
  }
}

function read(settings: LookSettings, key: LookKey): LookChange {
  switch (key) {
    case "appearance.skin":
      return { key, value: settings.skin };
    case "ai.persona_strictness":
      return { key, value: settings.strictness };
    case "appearance.expression_set":
      return { key, value: settings.expressionSet };
    case "appearance.expression_map":
      return { key, value: settings.expressionMap };
    default:
      return { key, value: settings.persona[key.slice("persona.".length) as PersonaField] };
  }
}

/** Shows the change at once, before the server has confirmed it. */
export function applyChange(model: LookModel, change: LookChange): LookModel {
  return { ...model, current: put(model.current, change) };
}

/** The server confirmed the change. */
export function markSaved(model: LookModel, change: LookChange): LookModel {
  return { ...model, saved: put(model.saved, change) };
}

/** The write failed: that one key goes back to the saved value; other keys are untouched. */
export function restore(model: LookModel, key: LookKey): LookModel {
  return { ...model, current: put(model.current, read(model.saved, key)) };
}

/** Writes one setting with PUT /api/settings; true only for an `ok` contract answer. */
export async function persistChange(
  change: LookChange,
  doFetch: FetchLike = fetch,
): Promise<boolean> {
  try {
    const res = await doFetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: change.key, value: change.value }),
    });
    if (!res.ok) return false;
    const parsed = UpdateSettingResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok;
  } catch {
    return false;
  }
}
