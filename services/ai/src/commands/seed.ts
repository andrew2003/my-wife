import type { CustomCommandInput } from "@my-wife/contracts";
import { renderMessage } from "../i18n";

/**
 * The canvas sample own command, `/hop`: a prompt command that sums up a meeting. The template
 * is the Vietnamese default text; the description repeats it per locale (decision Q-P).
 */
export function sampleCommands(): CustomCommandInput[] {
  const text = (locale: "vi" | "en") =>
    renderMessage({ key: "commands.seed.hop.template", params: {} }, locale);
  return [
    {
      kind: "prompt",
      name: "hop",
      aliases: [],
      description: { vi: text("vi"), en: text("en") },
      enabled: true,
      template: text("vi"),
    },
  ];
}
