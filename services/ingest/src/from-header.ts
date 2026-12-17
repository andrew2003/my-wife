/**
 * The sender of a mail, read strictly from the raw header block: it must hold only well-formed
 * header fields, exactly one of them `From`, with exactly one mailbox. Anything that parsers
 * could read in different ways gives null.
 */

const FIELD = /^([\x21-\x39\x3b-\x7e]+)[ \t]*:(.*)$/;
const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/;

const hasControl = (value: string) =>
  [...value].some((c) => c !== "\t" && (c < " " || c === "\x7f"));

/** Unfolded values of every `From` field, or null when the header block is malformed. */
function fromValues(raw: Buffer): string[] | null {
  const block = raw.toString("utf8").split(/\r?\n\r?\n/, 1)[0] ?? "";
  const fields: { name: string; value: string }[] = [];
  for (const line of block.replace(/\r?\n$/, "").split(/\r?\n/)) {
    if (line.includes("\r")) return null;
    const last = fields.at(-1);
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (!last) return null;
      last.value += line;
      continue;
    }
    const field = FIELD.exec(line);
    if (!field) return null;
    fields.push({ name: field[1]!.toLowerCase(), value: field[2]! });
  }
  return fields.filter((f) => f.name === "from").map((f) => f.value);
}

/** Drops comments and masks quoted strings as `"`; null when either is left open. */
function mask(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "\\") {
      if (!quoted && depth === 0) return null;
      i++;
    } else if (quoted) {
      quoted = c !== '"';
    } else if (c === "(") {
      depth++;
    } else if (depth > 0) {
      if (c === ")" && --depth === 0) out += " ";
    } else if (c === '"') {
      quoted = true;
      out += c;
    } else {
      out += c;
    }
  }
  return quoted || depth > 0 ? null : out;
}

/** The only sender address in lower case, or null. */
export function soleFromAddress(raw: Buffer): string | null {
  const values = fromValues(raw);
  const value = values?.length === 1 ? values[0]! : null;
  if (value === null || hasControl(value)) return null;
  const masked = mask(value);
  // A list or a group.
  if (masked === null || /[,;:]/.test(masked)) return null;
  const angled = /^[^<>@]*<([^<>]*)>\s*$/.exec(masked);
  const address = (angled ? angled[1]! : masked).trim();
  return ADDRESS.test(address) ? address.toLowerCase() : null;
}
