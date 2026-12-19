import type { Locale, MessageRef } from "@my-wife/contracts";
import en from "./locales/en.json";
import vi from "./locales/vi.json";

const CATALOGS: Record<Locale, Record<string, string>> = { en, vi };

/** Renders a locale key with `{param}` placeholders; falls back to `en`, then to the key. */
export function renderMessage(ref: MessageRef, locale: Locale): string {
  const template = CATALOGS[locale][ref.key] ?? CATALOGS.en[ref.key] ?? ref.key;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in ref.params ? String(ref.params[name]) : whole,
  );
}

/**
 * Literal text of a quick-reply option (ADR 0119): the sender's `label`, else the text of
 * `labelKey` when it is a notify locale key, else `labelKey` itself (user data such as a
 * category name, shown as entered).
 */
export function optionLabel(
  option: { labelKey: string; label?: string | undefined },
  locale: Locale,
): string {
  return (
    option.label ??
    CATALOGS[locale][option.labelKey] ??
    CATALOGS.en[option.labelKey] ??
    option.labelKey
  );
}
