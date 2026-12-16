import {
  CommandRouteErrorResponseSchema,
  CustomCommandInputSchema,
  ExpressionKeySchema,
  ListCustomCommandsResponseSchema,
  ListSystemCommandsResponseSchema,
  type CustomCommandInput,
  type ExpressionKey,
  type SystemCommand,
} from "@my-wife/contracts";
import { translate, type Locale } from "./i18n";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const CUSTOM_URL = "/api/ai/commands/custom";
const SYSTEM_URL = "/api/ai/commands/system";

export type CustomKind = CustomCommandInput["kind"];
export const CUSTOM_KINDS: readonly CustomKind[] = ["prompt", "mood", "shortcut"];

/** Longest description the contract accepts (CommandDescriptionSchema). */
const DESCRIPTION_MAX = 500;
const NAME_MAX = 32;

export type CommandsResult =
  { status: "ready"; custom: CustomCommandInput[]; system: SystemCommand[] } | { status: "error" };

/** Reads the own commands and the shipped system commands from the ai service. */
export async function loadCommands(doFetch: FetchLike = fetch): Promise<CommandsResult> {
  try {
    const [customRes, systemRes] = await Promise.all([
      doFetch(CUSTOM_URL, { cache: "no-store" }),
      doFetch(SYSTEM_URL, { cache: "no-store" }),
    ]);
    if (!customRes.ok || !systemRes.ok) return { status: "error" };
    const custom = ListCustomCommandsResponseSchema.safeParse(await customRes.json());
    const system = ListSystemCommandsResponseSchema.safeParse(await systemRes.json());
    if (!custom.success || !system.success) return { status: "error" };
    return { status: "ready", custom: custom.data.data.custom, system: system.data.data.commands };
  } catch {
    return { status: "error" };
  }
}

/** A refusal code of the write routes, or `failed` for a network or unexpected error. */
export type WriteResult = { ok: true } | { ok: false; error: string };

async function send(
  url: string,
  method: "POST" | "PUT" | "DELETE",
  body: unknown,
  doFetch: FetchLike,
): Promise<WriteResult> {
  try {
    const res = await doFetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (res.ok) return { ok: true };
    const parsed = CommandRouteErrorResponseSchema.safeParse(await res.json().catch(() => null));
    return { ok: false, error: parsed.success ? parsed.data.error : "failed" };
  } catch {
    return { ok: false, error: "failed" };
  }
}

export const createCustom = (input: CustomCommandInput, doFetch: FetchLike = fetch) =>
  send(CUSTOM_URL, "POST", input, doFetch);

/** Replaces the named command in one atomic call: an edit, a rename or a switch. */
export const replaceCustom = (
  name: string,
  input: CustomCommandInput,
  doFetch: FetchLike = fetch,
) => send(`${CUSTOM_URL}/${encodeURIComponent(name)}`, "PUT", input, doFetch);

export const deleteCustom = (name: string, doFetch: FetchLike = fetch) =>
  send(`${CUSTOM_URL}/${encodeURIComponent(name)}`, "DELETE", undefined, doFetch);

/** The two-step form: a kind, a name and one free-text body. `orig` is the name being edited. */
export interface CmdDraft {
  kind: CustomKind;
  name: string;
  body: string;
  orig: string;
}

export const EMPTY_DRAFT: CmdDraft = { kind: "prompt", name: "", body: "", orig: "" };

/** Keeps lowercase letters, digits and underscores, at most 32 characters. */
export function normalizeName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, NAME_MAX);
}

const findSystem = (system: readonly SystemCommand[], word: string) =>
  system.find((c) => c.name === word || c.aliases.includes(word));

/** The name of an expression in the current locale (the same words as the Expressions card). */
export function expressionName(key: string, locale: Locale): string {
  const name = translate(locale, `settings.expr.option.${key}`);
  return name.startsWith("settings.expr.option.") ? key : name;
}

/** Lowercase, no accents, single spaces: so "Vui", "vui" and "VUI" match alike. */
function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Finds the expression a mood body names (Q-Q): the raw key, or the localized name of an
 * expression, as a whole word of a comma part ("excited, Joyful expression").
 */
export function expressionOf(body: string, locale: Locale): ExpressionKey | null {
  const names = ExpressionKeySchema.options.map((key) => ({
    key,
    words: [fold(key), fold(expressionName(key, locale))],
  }));
  for (const part of body.split(",").map(fold)) {
    for (const { key, words } of names)
      if (words.some((w) => ` ${part} `.includes(` ${w} `))) return key;
  }
  return null;
}

/** The one-line body of an own command, as the list and the form show it. */
export function bodyOf(
  command: CustomCommandInput,
  system: readonly SystemCommand[],
  locale: Locale,
): string {
  if (command.kind === "prompt") return command.template;
  if (command.kind === "mood") return expressionName(command.expressionKey, locale);
  const target =
    system.find((c) => c.id === command.targetCommandId)?.name ?? command.targetCommandId;
  return ["/" + target, ...command.presetArgs].join(" ");
}

/**
 * What a list row and the try answer show: the description of the current locale. An empty
 * description falls back to the body; a mood never shows its raw key.
 */
export function rowText(
  command: CustomCommandInput,
  system: readonly SystemCommand[],
  locale: Locale,
): string {
  return command.description[locale].trim() || bodyOf(command, system, locale);
}

export function draftFromCustom(
  command: CustomCommandInput,
  system: readonly SystemCommand[],
  locale: Locale,
): CmdDraft {
  return {
    kind: command.kind,
    name: command.name,
    body: bodyOf(command, system, locale),
    orig: command.name,
  };
}

/**
 * Turns the draft into a command the contract accepts, or null. The body is also written as
 * the description in both locales (Q-P). A mood body maps to an expression only when it is a
 * known key (Q-Q). A shortcut body is `/<command> <arguments>` and must name a system command.
 * Editing keeps the aliases and the switch of the command being replaced.
 */
export function draftToInput(
  draft: CmdDraft,
  system: readonly SystemCommand[],
  previous: CustomCommandInput | undefined,
  locale: Locale,
): CustomCommandInput | null {
  const body = draft.body.trim();
  const description = { vi: body.slice(0, DESCRIPTION_MAX), en: body.slice(0, DESCRIPTION_MAX) };
  // A mood body only names an expression, so editing it keeps the stored description.
  const keep = draft.kind === "mood" && previous?.kind === "mood";
  const base = {
    name: draft.name,
    aliases: previous?.aliases ?? [],
    description: keep ? previous.description : description,
    enabled: previous?.enabled ?? true,
  };
  let raw: unknown;
  if (draft.kind === "prompt") raw = { ...base, kind: "prompt", template: body };
  else if (draft.kind === "mood") {
    const key = expressionOf(body, locale);
    if (key === null) return null;
    raw = { ...base, kind: "mood", expressionKey: key };
  } else {
    const [word = "", ...args] = body.replace(/^\//, "").split(/\s+/);
    const target = findSystem(system, word);
    if (!target) return null;
    raw = {
      ...base,
      kind: "shortcut",
      targetCommandId: target.id,
      presetArgs: args.filter(Boolean),
    };
  }
  const parsed = CustomCommandInputSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** True when the name is used by a system command, an alias or another own command. */
export function nameTaken(
  draft: CmdDraft,
  custom: readonly CustomCommandInput[],
  system: readonly SystemCommand[],
): boolean {
  if (draft.name === "" || draft.name === draft.orig) return false;
  const used = [
    ...system.flatMap((c) => [c.name, ...c.aliases]),
    ...custom.flatMap((c) => [c.name, ...c.aliases]),
  ];
  return used.includes(draft.name);
}

export function isReady(
  draft: CmdDraft,
  custom: readonly CustomCommandInput[],
  system: readonly SystemCommand[],
  locale: Locale,
): boolean {
  if (draft.name === "" || draft.body.trim() === "" || nameTaken(draft, custom, system))
    return false;
  const previous = custom.find((c) => c.name === draft.orig);
  return draftToInput(draft, system, previous, locale) !== null;
}

export type TryResult =
  | { kind: "empty" }
  | { kind: "plain" }
  | { kind: "unknown" }
  | { kind: "off"; name: string }
  | { kind: "hit"; name: string; description: string };

/** How the bot would read a typed message, worked out here from the two lists. */
export function tryCommand(
  text: string,
  custom: readonly CustomCommandInput[],
  system: readonly SystemCommand[],
  locale: Locale,
): TryResult {
  if (text === "") return { kind: "empty" };
  if (!text.startsWith("/")) return { kind: "plain" };
  const word = text.slice(1).split(" ")[0] ?? "";
  const own = custom.find((c) => c.name === word || c.aliases.includes(word));
  if (own) {
    const name = "/" + own.name;
    return own.enabled
      ? { kind: "hit", name, description: rowText(own, system, locale) }
      : { kind: "off", name };
  }
  const shipped = findSystem(system, word);
  if (shipped)
    return {
      kind: "hit",
      name: "/" + shipped.name,
      description: translate(locale, shipped.descriptionKey),
    };
  return { kind: "unknown" };
}
