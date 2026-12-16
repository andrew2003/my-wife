"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { fixedRemarkKey, loadRemark, remarkScreen, showsCompanion } from "../lib/companion";
import {
  readRemarkFacts,
  screenNeedsFacts,
  subscribeRemarkFacts,
  type RemarkFacts,
} from "../lib/companion-facts";
import { translate, type Locale } from "../lib/i18n";
import type { Mode, Skin } from "../lib/theme";
import { CompanionPanelView, type CompanionStatus } from "./companion-panel-view";

/** Loads the remark of the current screen; renders nothing on the dashboard and focus session. */
export function CompanionPanel({
  locale,
  artAvailable,
  skin,
  mode,
}: {
  locale: Locale;
  artAvailable: boolean;
  skin?: Skin;
  mode?: Mode;
}) {
  // No router context (a bare render) counts as the dashboard: no panel.
  const pathname = usePathname() ?? "/";
  const visible = showsCompanion(pathname);
  const screen = remarkScreen(pathname);
  const fixedKey = fixedRemarkKey(screen);
  // A screen with facts publishes them; until then the bubble keeps its typing dots.
  const published = useSyncExternalStore(
    subscribeRemarkFacts,
    () => readRemarkFacts(screen),
    () => undefined,
  );
  const waiting = screenNeedsFacts(screen) && published === undefined;
  const factsKey = JSON.stringify(published ?? null);
  const [state, setState] = useState<{ screen: string; status: CompanionStatus; text?: string }>({
    screen,
    status: "loading",
  });

  useEffect(() => {
    if (!visible || fixedKey || waiting) return;
    let cancelled = false;
    setState({ screen, status: "loading" });
    const facts = (JSON.parse(factsKey) as RemarkFacts | null) ?? {};
    void loadRemark(screen, locale, fetch, facts).then((res) => {
      if (cancelled) return;
      setState(
        res.status === "ready"
          ? { screen, status: "ready", text: res.text }
          : { screen, status: "error" },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [visible, screen, fixedKey, locale, waiting, factsKey]);

  if (!visible) return null;
  // A stale remark from the previous screen is never shown while the new one loads.
  if (fixedKey) {
    return (
      <CompanionPanelView
        locale={locale}
        status="ready"
        text={translate(locale, fixedKey)}
        artAvailable={artAvailable}
        {...(skin ? { skin } : {})}
        {...(mode ? { mode } : {})}
      />
    );
  }
  const current =
    state.screen === screen && !waiting ? state : { screen, status: "loading" as const };
  return (
    <CompanionPanelView
      locale={locale}
      status={current.status}
      {...(current.text ? { text: current.text } : {})}
      artAvailable={artAvailable}
      {...(skin ? { skin } : {})}
      {...(mode ? { mode } : {})}
    />
  );
}
