import { PersonaListSchema, SETTINGS, type Locale } from "@my-wife/contracts";
import { renderMessage } from "../i18n";

type Field = "address_user" | "self_reference";

/**
 * The enabled terms of the user's locale from the saved list. An empty, missing or invalid
 * list falls back to the defaults in the ai locale files (same values as the web defaults).
 */
function resolveTerms(locale: Locale, values: Record<string, unknown>, field: Field): string {
  const parsed = PersonaListSchema.safeParse(values[`persona.${field}`]);
  const enabled = parsed.success
    ? parsed.data[locale].filter((t) => t.enabled).map((t) => t.text)
    : [];
  if (enabled.length > 0) return enabled.join(" / ");
  const defaults = renderMessage({ key: `ai.persona.default.${field}`, params: {} }, locale);
  return defaults.split("|").join(" / ");
}

/** Basic persona: voice text and address terms come from the locale files. */
export function buildSystemPrompt(
  locale: Locale,
  memories: readonly string[] = [],
  summaries: readonly string[] = [],
  strictness: number = SETTINGS["ai.persona_strictness"].default,
  settings: Record<string, unknown> = {},
): string {
  const self = resolveTerms(locale, settings, "self_reference");
  const user = resolveTerms(locale, settings, "address_user");
  const voice = renderMessage({ key: "ai.persona.voice", params: { self, user } }, locale);
  // Tone only: the strictness level never reaches money or penalty decisions, which are code.
  const tone = renderMessage({ key: `ai.persona.tone.${strictness}`, params: {} }, locale);
  const lines = [voice, tone];
  const bullet = (m: string) => `- ${m.replace(/\s+/g, " ")}`;
  // Memories are stored data: listed under a header that says so, one per line.
  if (memories.length > 0) {
    lines.push(
      renderMessage({ key: "ai.memory.header", params: {} }, locale),
      ...memories.map(bullet),
    );
  }
  // Summaries are model-written and informational only; they never count as confirmed facts.
  if (summaries.length > 0) {
    lines.push(
      renderMessage({ key: "ai.summary.header", params: {} }, locale),
      ...summaries.map(bullet),
    );
  }
  return lines.join("\n");
}
