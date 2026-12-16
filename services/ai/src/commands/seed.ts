import type { CustomCommandInput } from "@my-wife/contracts";
import { renderMessage } from "../i18n";

/** The canvas sample own command, `/hop`: a mood command that makes the companion hop with joy. */
export function sampleCommands(): CustomCommandInput[] {
  const description = (locale: "vi" | "en") =>
    renderMessage({ key: "commands.seed.hop.description", params: {} }, locale);
  return [
    {
      kind: "mood",
      name: "hop",
      aliases: [],
      description: { vi: description("vi"), en: description("en") },
      enabled: true,
      expressionKey: "joy",
    },
  ];
}
