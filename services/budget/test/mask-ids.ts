/**
 * A UUID that stands on its own, also inside a composed id such as
 * `txn-recorded-<uuid>`.
 */
const UUID =
  /(?<![0-9a-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-z])/gi;

/**
 * Blanks random ids before a text is searched for a leaked value, so that the
 * digits of an id never match. Everything else is left as it is.
 */
export const maskIds = (text: string): string => text.replace(UUID, "<id>");
