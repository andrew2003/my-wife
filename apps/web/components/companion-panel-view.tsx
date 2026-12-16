import type { ArtMode } from "../lib/art-url";
import { companionArtKey } from "../lib/companion";
import { DEFAULT_SKIN, type Skin } from "../lib/theme";
import { translate, type Locale } from "../lib/i18n";
import { Mascot } from "./mascot";
import { SpeechBubble } from "./speech-bubble";

export type CompanionStatus = "loading" | "ready" | "error";

/** Character and a speech bubble: the remark, typing dots, or the fixed fallback sentence. */
export function CompanionPanelView({
  locale,
  status,
  text,
  artAvailable,
  skin = DEFAULT_SKIN,
  mode,
}: {
  locale: Locale;
  status: CompanionStatus;
  text?: string;
  artAvailable: boolean;
  skin?: Skin;
  mode?: ArtMode;
}) {
  const shown =
    status === "ready" && text
      ? text
      : status === "loading"
        ? undefined
        : translate(locale, "companion.fallback");
  return (
    <aside className="companion-panel" aria-label={translate(locale, "companion.label")}>
      <SpeechBubble
        {...(shown ? { text: shown } : {})}
        typingLabel={translate(locale, "companion.loading")}
      />
      <div className="companion-figure">
        <span className="companion-halo" aria-hidden="true" />
        <Mascot
          artKey={companionArtKey(skin)}
          size="large"
          alt={translate(locale, "companion.art_alt")}
          available={artAvailable}
          {...(mode ? { mode } : {})}
        />
      </div>
    </aside>
  );
}
