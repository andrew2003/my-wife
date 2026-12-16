"use client";

import { SETTINGS } from "@my-wife/contracts";
import { useCallback, useEffect, useState } from "react";
import { clearRemarkFacts, publishRemarkFacts } from "../lib/companion-facts";
import { localDayAndTime } from "../lib/dashboard";
import type { Locale } from "../lib/i18n";
import {
  finishEarly,
  gridRange,
  loadDay,
  loadDays,
  loadScheduleSettings,
  loadSyncChips,
  parseTab,
  performAction,
  remarkFacts,
  requestLeave,
  type ActionResult,
  type DayData,
  type DaysData,
  type Loadable,
  type ScheduleSettings,
  type ScheduleTab,
  type SyncChips,
  type Text,
} from "../lib/schedule-screen";
import { loadReview } from "../lib/weekly-review";
import { ScheduleView, type ClosedAction } from "./schedule-view";
import type { ReviewState } from "./schedule-panels";

const DEFAULT_SETTINGS: ScheduleSettings = {
  timeZone: SETTINGS["calendar.time_zone"].default,
  weekStartDay: SETTINGS["calendar.week_start_day"].default,
  supervision: SETTINGS["monitor.supervision_level"].default,
};
const LOADING = { status: "loading" } as const;
const SLOW_TICK_MS = 30_000;
const REFRESH_MS = 60_000;

/** Loads the screen's routes (each with its own state) and wires the tabs and the actions. */
export function ScheduleScreen({ locale, initialTab }: { locale: Locale; initialTab?: string }) {
  const [tab, setTab] = useState<ScheduleTab>(parseTab(initialTab));
  const [settings, setSettings] = useState<ScheduleSettings | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [day, setDay] = useState<Loadable<DayData>>(LOADING);
  const [days, setDays] = useState<Loadable<DaysData>>(LOADING);
  const [chips, setChips] = useState<Loadable<SyncChips>>(LOADING);
  const [review, setReview] = useState<ReviewState>(LOADING);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [closed, setClosed] = useState<ClosedAction | null>(null);
  const [actionError, setActionError] = useState<Text | null>(null);
  const [pending, setPending] = useState(false);
  const [hasCamera, setHasCamera] = useState(false);

  const effective = settings ?? DEFAULT_SETTINGS;
  const today =
    settings && nowMs > 0 ? localDayAndTime(new Date(nowMs), effective.timeZone).day : "";

  const fetchDay = useCallback(async (zone: string) => {
    const at = Date.now();
    setNowMs(at);
    setDay(await loadDay(localDayAndTime(new Date(at), zone).day));
  }, []);
  const fetchDays = useCallback(async (s: ScheduleSettings) => {
    const at = localDayAndTime(new Date(), s.timeZone).day;
    setDays(await loadDays(gridRange(at, s.weekStartDay)));
  }, []);
  const fetchReview = useCallback(async () => {
    const res = await loadReview(undefined);
    setReview(
      res.status === "ready"
        ? { status: "ready", data: res.review }
        : res.status === "error"
          ? { status: "error" }
          : { status: "empty" },
    );
  }, []);

  const loadAll = useCallback(async () => {
    setHasCamera(typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia);
    const s = await loadScheduleSettings();
    setSettings(s);
    setNowMs(Date.now());
    await Promise.all([
      fetchDay(s.timeZone),
      fetchDays(s),
      loadSyncChips().then(setChips),
      fetchReview(),
    ]);
  }, [fetchDay, fetchDays, fetchReview]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // The countdown follows the browser clock every second while a block runs; the day is read
  // again every minute so the rows follow the server.
  const running =
    day.status === "ready" && day.data.blocks.some((b) => b.occurrence.state === "in_progress");
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), running ? 1000 : SLOW_TICK_MS);
    return () => clearInterval(id);
  }, [running]);
  useEffect(() => {
    if (!settings) return;
    const id = setInterval(() => void fetchDay(settings.timeZone), REFRESH_MS);
    return () => clearInterval(id);
  }, [settings, fetchDay]);

  // The companion remark of this screen needs the task count and the block after the running one.
  useEffect(() => {
    if (day.status === "loading" || review.status === "loading" || today === "") return;
    const planned =
      review.status === "ready"
        ? (review.data.tasks.perDay.find((d) => d.day === today)?.planned ?? null)
        : null;
    publishRemarkFacts(
      "schedule",
      day.status === "ready" ? remarkFacts(day.data.blocks, planned) : null,
    );
  }, [day, review, today]);
  useEffect(() => () => clearRemarkFacts("schedule"), []);

  const onTab = (next: ScheduleTab) => {
    setTab(next);
    window.history.replaceState(null, "", `/schedule?tab=${next}`);
  };

  const act = async (run: () => Promise<ActionResult>, record: ClosedAction) => {
    setPending(true);
    setActionError(null);
    await performAction(run, record, {
      select: setSelectedId,
      close: setClosed,
      fail: setActionError,
      refresh: () =>
        Promise.all([fetchDay(effective.timeZone), fetchDays(effective), fetchReview()]),
    });
    setPending(false);
  };

  return (
    <ScheduleView
      locale={locale}
      tab={tab}
      today={today}
      nowMs={nowMs}
      settings={effective}
      hasCamera={hasCamera}
      day={day}
      days={days}
      chips={chips}
      review={review}
      selectedId={selectedId}
      closed={closed}
      actionError={actionError}
      pending={pending}
      onTab={onTab}
      onSelect={(id) => {
        setSelectedId(id);
        setActionError(null);
      }}
      onFinishEarly={(block) =>
        void act(() => finishEarly(block.occurrence.id as string), {
          blockId: block.id,
          kind: "finish_early",
        })
      }
      onLeave={(block, reason) =>
        void act(() => requestLeave(block.occurrence.id as string, reason), {
          blockId: block.id,
          kind: "leave",
          reason,
        })
      }
      onRetryDay={() => {
        setDay(LOADING);
        setDays(LOADING);
        void fetchDay(effective.timeZone);
        void fetchDays(effective);
      }}
      onRetryReview={() => {
        setReview(LOADING);
        void fetchReview();
      }}
    />
  );
}
