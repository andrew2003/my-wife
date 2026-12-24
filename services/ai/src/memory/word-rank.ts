/** Ranks texts by the words they share with a query, for users without an embedding model. */

/**
 * Vietnamese is often typed without diacritics, so they are dropped on both sides. NFD splits off
 * the combining marks; the letter d with stroke has no decomposition and is replaced by itself.
 */
const fold = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replaceAll("\u0111", "d");

/** Words and pairs of neighbouring words; Vietnamese words are often two syllables. */
function termsOf(text: string): Set<string> {
  const words = fold(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return new Set([...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)]);
}

/**
 * Most related first; a shared term counts more the fewer items have it, and one that all have
 * counts nothing. Equal items keep the order they came in.
 */
export function rankByWords<T>(
  items: readonly T[],
  textOf: (item: T) => string,
  query: string,
): T[] {
  const docs = items.map((item) => ({ item, terms: termsOf(textOf(item)), score: 0 }));
  for (const term of termsOf(query)) {
    const having = docs.filter((d) => d.terms.has(term));
    for (const doc of having) doc.score += Math.log(docs.length / having.length);
  }
  return docs.sort((a, b) => b.score - a.score).map((d) => d.item);
}
