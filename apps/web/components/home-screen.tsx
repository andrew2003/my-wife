"use client";

import { SETTINGS, type ActionItem } from "@my-wife/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { loadOverview } from "../lib/budget-overview";
import { loadRemark } from "../lib/companion";
import { localDayAndTime } from "../lib/dashboard";
import { completeTask, homeFacts, loadActionItems, progressAfter, reactionText } from "../lib/home";
import type { Locale } from "../lib/i18n";
import {
  loadDay,
  loadScheduleSettings,
  type DayData,
  type Loadable,
  type ScheduleSettings,
} from "../lib/schedule-screen";
import type { Mode, Skin } from "../lib/theme";
import { useArt } from "./art-context";
import { HomeView, type BudgetState, type HomeReaction, type HomeViewProps } from "./home-view";

const LOADING = { status: "loading" } as const;
const TICK_MS = 1000;
const REFRESH_MS = 60_000;

/** Loads the routes of Home, each with its own state, and saves a tick. */
export function HomeScreen({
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
  const { expressions } = useArt();
  const [settings, setSettings] = useState<ScheduleSettings | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [hasCamera, setHasCamera] = useState(false);
  const [day, setDay] = useState<Loadable<DayData>>(LOADING);
  const [budget, setBudget] = useState<BudgetState>(LOADING);
  const [todo, setTodo] = useState<Loadable<ActionItem[]>>(LOADING);
  const [remark, setRemark] = useState<HomeViewProps["remark"]>(LOADING);
  const [reaction, setReaction] = useState<HomeReaction | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set<string>());
  const asked = useRef(false);
  // A second tap can come before the first answers, so both read the latest day and ticks.
  const latestDay = useRef(day);
  latestDay.current = day;
  const saved = useRef(new Set<string>());
  const zone = settings?.timeZone ?? SETTINGS["calendar.time_zone"].default;

  const fetchDay = useCallback(async (timeZone: string) => {
    const next = await loadDay(localDayAndTime(new Date(), timeZone).day);
    // A failed quiet refresh keeps the day already on screen.
    setDay((prev) => (next.status === "error" && prev.status === "ready" ? prev : next));
  }, []);
  const fetchBudget = useCallback(async () => {
    const res = await loadOverview();
    setBudget(
      res.status === "ready" ? { status: "ready", overview: res.overview } : { status: res.status },
    );
  }, []);
  const fetchTodo = useCallback(async () => setTodo(await loadActionItems()), []);

  useEffect(() => {
    setNowMs(Date.now());
    setHasCamera(!!navigator.mediaDevices?.getUserMedia);
    void loadScheduleSettings().then(setSettings);
    void fetchBudget();
    void fetchTodo();
    const id = setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [fetchBudget, fetchTodo]);

  useEffect(() => {
    if (!settings) return;
    void fetchDay(settings.timeZone);
    const id = setInterval(() => void fetchDay(settings.timeZone), REFRESH_MS);
    return () => clearInterval(id);
  }, [settings, fetchDay]);

  // Asked once, when the day is known: the facts of the remark come from it.
  useEffect(() => {
    if (day.status === "loading" || asked.current) return;
    asked.current = true;
    const facts = day.status === "ready" ? homeFacts(day.data.blocks) : {};
    void loadRemark("home", locale, fetch, facts).then((res) =>
      setRemark(res.status === "ready" ? { status: "ready", text: res.text } : { status: "error" }),
    );
  }, [day, locale]);

  const onComplete = async (occurrenceId: string) => {
    setPendingIds((prev) => new Set(prev).add(occurrenceId));
    setErrorKey(null);
    const res = await completeTask(occurrenceId);
    const current = latestDay.current;
    if (res.ok && current.status === "ready") {
      saved.current.add(occurrenceId);
      const title = current.data.blocks.find((b) => b.occurrence.id === occurrenceId)?.name ?? "";
      const progress = progressAfter(current.data.blocks, saved.current);
      setReaction((prev) => ({
        ...reactionText(locale, title, progress),
        seq: (prev?.seq ?? 0) + 1,
      }));
    } else if (!res.ok) {
      setErrorKey(res.errorKey);
    }
    // Either way the server is the truth: the rows and the open items are read again.
    await Promise.all([fetchDay(zone), fetchTodo()]);
    setPendingIds((prev) => new Set([...prev].filter((id) => id !== occurrenceId)));
  };

  return (
    <HomeView
      locale={locale}
      day={day}
      budget={budget}
      todo={todo}
      nowMs={nowMs}
      zone={zone}
      hasCamera={hasCamera}
      supervision={settings?.supervision ?? SETTINGS["monitor.supervision_level"].default}
      remark={remark}
      reaction={reaction}
      errorKey={errorKey}
      pendingIds={pendingIds}
      artAvailable={artAvailable}
      expressions={expressions}
      {...(skin ? { skin } : {})}
      {...(mode ? { mode } : {})}
      onComplete={(id) => void onComplete(id)}
      onRetryDay={() => {
        setDay(LOADING);
        void fetchDay(zone);
      }}
      onRetryBudget={() => {
        setBudget(LOADING);
        void fetchBudget();
      }}
      onRetryTodo={() => {
        setTodo(LOADING);
        void fetchTodo();
      }}
    />
  );
}
