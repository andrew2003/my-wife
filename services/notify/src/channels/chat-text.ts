/** Longest text of one chat message: the Discord limit, which Telegram also takes. */
const CHAT_MESSAGE_MAX = 2000;

/** Splits a long answer at a line or word break so that every channel accepts each part. */
export function splitChatText(text: string, max = CHAT_MESSAGE_MAX): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max + 1);
    const at = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(" "));
    const cut = at > 0 ? at : max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}
