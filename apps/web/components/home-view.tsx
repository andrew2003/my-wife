"use client";

import type { ActionItem } from "@my-wife/contracts";
import { useEffect, useRef } from "react";
import type { Overview } from "../lib/budget-overview";
import { companionArtKey } from "../lib/companion";
import { localDayAndTime } from "../lib/dashboard";
import { resolveExpression, type ExpressionSettings } from "../lib/expressions";
import {
  budgetCard,
  dayProgress,
  nextBlock,
  nextUp,
  todoRows,
  wheelRows,
  type WheelRow,
} from "../lib/home";
import { translate, type Locale } from "../lib/i18n";
import { dayTitle } from "../lib/schedule-format";
import type { DayData, Loadable, Text } from "../lib/schedule-screen";
import type { Mode, Skin } from "../lib/theme";
import { DEFAULT_SKIN } from "../lib/theme";
import { Mascot } from "./mascot";
import { SpeechBubble } from "./speech-bubble";
import { Card, Chip, EmptyState, ErrorState, ProgressBar, ScrollArea, Skeleton } from "./ui";

export type BudgetState =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "error" }
  | { status: "ready"; overview: Overview };

export interface HomeReaction {
  text: string;
  allDone: boolean;
  /** Grows with every tick, so the animations play again. */
  seq: number;
}

export interface HomeViewProps {
  locale: Locale;
  day: Loadable<DayData>;
  budget: BudgetState;
  todo: Loadable<ActionItem[]>;
  /** The browser clock, passed in so the view never reads it. */
  nowMs: number;
  /** `calendar.time_zone`. */
  zone: string;
  hasCamera: boolean;
  /** `monitor.supervision_level`. */
  supervision: string;
  remark: { status: "loading" } | { status: "ready"; text: string } | { status: "error" };
  reaction: HomeReaction | null;
  errorKey: string | null;
  /** Ticks in flight; their rows are disabled. */
  pendingIds: ReadonlySet<string>;
  artAvailable: boolean;
  skin?: Skin;
  mode?: Mode;
  expressions: ExpressionSettings;
  onComplete: (occurrenceId: string) => void;
  onRetryDay: () => void;
  onRetryBudget: () => void;
  onRetryTodo: () => void;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;
type ViewProps = HomeViewProps & { t: Translate };

const BUBBLES = 6;

/** Presentational Home screen of the `Dashboard` artboard. */
export function HomeView(props: HomeViewProps) {
  const t: Translate = (key, params) => translate(props.locale, key, params);
  const all = { ...props, t };
  return (
    <div className="home">
      <h1 className="home-sr-only">{t("home.title")}</h1>
      <div className="home-side">
        <DayCard {...all} />
        <NextUpCard {...all} />
      </div>
      <Hero {...all} />
      <div className="home-side">
        <BudgetCycleCard {...all} />
        <TodoCard {...all} />
      </div>
    </div>
  );
}

function DayCard(props: ViewProps) {
  const { t, day, zone, nowMs, locale } = props;
  const blocks = day.status === "ready" ? day.data.blocks : [];
  const now = localDayAndTime(new Date(nowMs), zone);
  const rows = wheelRows(blocks, zone, day.status === "ready" && day.data.date === now.day);
  const progress = dayProgress(blocks);
  const centreId = rows.find((r) => r.centre)?.id;
  const wheel = useRef<HTMLDivElement>(null);

  // Centres the running (or next) row; a reload of the same day leaves the scroll alone.
  useEffect(() => {
    const area = wheel.current?.querySelector<HTMLElement>(".home-wheel");
    const row = area?.querySelector<HTMLElement>('[data-centre="true"]');
    if (area && row) area.scrollTop = row.offsetTop - (area.clientHeight - row.clientHeight) / 2;
  }, [centreId]);

  let body;
  if (day.status === "loading") {
    body = <Skeleton label={t("home.day.loading")} height="20rem" />;
  } else if (day.status === "error") {
    body = (
      <ErrorState
        title={t("home.day.error")}
        retryLabel={t("home.retry")}
        onRetry={props.onRetryDay}
      />
    );
  } else if (rows.length === 0) {
    body = <EmptyState title={t("home.day.empty")} />;
  } else {
    body = (
      <>
        <ProgressBar value={progress.percent} label={t("home.day.progress")} />
        <div className="home-date">
          <span>{dayTitle(locale, day.data.date)}</span>
          <span className="home-now">{t("home.day.now", { time: now.time })}</span>
        </div>
        {props.errorKey ? (
          <p role="alert" className="home-error">
            {t(props.errorKey)}
          </p>
        ) : null}
        <div ref={wheel}>
          <ScrollArea label={t("home.day.wheel_label")} maxHeight="312px" className="home-wheel">
            <ul>
              {rows.map((row) => (
                <li key={row.id} data-centre={row.centre} className={`home-tone-${row.tone}`}>
                  <span className="home-time">{row.time}</span>
                  <Row {...props} row={row} />
                </li>
              ))}
            </ul>
          </ScrollArea>
        </div>
        <span className="home-hint">{t("home.day.hint")}</span>
      </>
    );
  }

  return (
    <Card className="home-card home-day">
      <div className="home-head">
        <h2>{t("home.day.title")}</h2>
        <span className="home-head-side">
          {rows.length > 0 ? (
            <span className="home-count">
              {t("home.day.count", { done: progress.done, total: progress.total })}
            </span>
          ) : null}
          <a href="/schedule">{t("home.day.view")}</a>
        </span>
      </div>
      {body}
    </Card>
  );
}

function Row(props: ViewProps & { row: WheelRow }) {
  const { row, t } = props;
  const say = (value: Text) => t(value.key, value.params);
  const content = (
    <>
      <span className="home-ring" aria-hidden="true">
        {row.tone === "done" ? (
          <svg viewBox="0 0 24 24" width="16" height="16">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        ) : null}
      </span>
      <span className="home-row-text">
        <span className="home-row-title">{row.title}</span>
        <span className="home-row-sub">{say(row.sub)}</span>
      </span>
      <Chip className="home-state">{say(row.chip)}</Chip>
    </>
  );
  const id = row.completeId;
  if (id === null) return <div className="home-row ">{content}</div>;
  return (
    <button
      type="button"
      className="home-row "
      disabled={props.pendingIds.has(id)}
      onClick={() => props.onComplete(id)}
    >
      {content}
    </button>
  );
}

function NextUpCard(props: ViewProps) {
  const { t, day, nowMs } = props;
  const view = day.status === "ready" ? nextUp(nextBlock(day.data.blocks), nowMs, props) : null;
  let body;
  if (day.status === "loading") {
    body = <Skeleton label={t("home.next.loading")} height="4rem" />;
  } else if (day.status === "error") {
    body = (
      <ErrorState
        title={t("home.next.error")}
        retryLabel={t("home.retry")}
        onRetry={props.onRetryDay}
      />
    );
  } else if (!view) {
    body = <p className="home-muted">{t("home.next.none")}</p>;
  } else {
    body = (
      <>
        <div className="home-next-text">
          <span className="home-label">{t("home.next.title")}</span>
          <span className="home-next-title">{view.title}</span>
          <span className="home-muted">{t(view.range.key, view.range.params)}</span>
        </div>
        <span className="home-next-count">{view.count}</span>
      </>
    );
  }
  return (
    <Card className={view ? "home-card home-next" : "home-card"}>
      {view ? null : <span className="home-label">{t("home.next.title")}</span>}
      {body}
    </Card>
  );
}

function Hero(props: ViewProps) {
  const { t, remark, reaction, day } = props;
  const href =
    day.status === "ready"
      ? nextUp(nextBlock(day.data.blocks), props.nowMs, props)?.href
      : undefined;
  const say =
    reaction?.text ??
    (remark.status === "ready"
      ? remark.text
      : remark.status === "error"
        ? t("home.bubble.fallback")
        : undefined);
  const skin = props.skin ?? DEFAULT_SKIN;
  return (
    <section className="home-hero" aria-label={t("home.character.label")}>
      <span className="home-halo" aria-hidden="true" />
      {Array.from({ length: BUBBLES }, (_, i) => (
        <span key={i} className="home-rise" aria-hidden="true" />
      ))}
      <span className="home-shadow" aria-hidden="true" />
      <div className="home-float">
        <div key={reaction?.seq ?? 0} className={reaction ? "home-hop" : undefined}>
          <div className="home-figure">
            <Mascot
              artKey={companionArtKey(skin)}
              size="large"
              alt={t("companion.art_alt")}
              available={props.artAvailable}
              {...(props.mode ? { mode: props.mode } : {})}
            />
          </div>
        </div>
      </div>
      <div className="home-bubble">
        <SpeechBubble {...(say ? { text: say } : {})} typingLabel={t("companion.loading")} />
        {reaction ? (
          <span key={reaction.seq} className="home-sticker" aria-hidden="true">
            <Mascot
              artKey={resolveExpression(
                props.expressions,
                reaction.allDone ? "praised" : "task_done",
              )}
              size="small"
              alt=""
              available={props.artAvailable}
            />
          </span>
        ) : null}
      </div>
      {href ? (
        <a className="home-focus" href={href}>
          {t("home.focus.start")}
        </a>
      ) : null}
    </section>
  );
}

function BudgetCycleCard(props: ViewProps) {
  const { t, budget } = props;
  const card = budget.status === "ready" ? budgetCard(budget.overview) : null;
  const link = <a href="/budget">{t("home.budget.view")}</a>;
  let body;
  if (budget.status === "loading") {
    body = <Skeleton label={t("home.budget.loading")} height="6rem" />;
  } else if (budget.status === "error") {
    body = (
      <ErrorState
        title={t("home.budget.error")}
        retryLabel={t("home.retry")}
        onRetry={props.onRetryBudget}
      />
    );
  } else if (!card) {
    body = (
      <>
        <EmptyState title={t("home.budget.empty")} />
        <div className="home-budget-foot">{link}</div>
      </>
    );
  } else {
    body = (
      <>
        <span className="home-budget-total">{card.total}</span>
        <ProgressBar value={card.percent} label={t("home.budget.progress")} />
        <div className="home-budget-foot">
          <span className="home-muted">{t("home.budget.limit", { amount: card.limit })}</span>
          {link}
        </div>
      </>
    );
  }
  return (
    <Card className="home-card home-budget">
      <div className="home-budget-head">
        <h2 className="home-label">{t("home.budget.title")}</h2>
        {card ? (
          <Chip className="home-gold">
            {t("home.budget.week", { week: card.week, weeks: card.weeks })}
          </Chip>
        ) : null}
      </div>
      {body}
    </Card>
  );
}

function TodoCard(props: ViewProps) {
  const { t, todo, zone, nowMs, locale } = props;
  let body;
  if (todo.status === "loading") {
    body = <Skeleton label={t("home.todo.loading")} height="12rem" />;
  } else if (todo.status === "error") {
    body = (
      <ErrorState
        title={t("home.todo.error")}
        retryLabel={t("home.retry")}
        onRetry={props.onRetryTodo}
      />
    );
  } else if (todo.data.length === 0) {
    body = <EmptyState title={t("home.todo.empty")} />;
  } else {
    body = (
      <ScrollArea label={t("home.todo.list_label")} maxHeight="420px" className="home-items">
        {todoRows(todo.data, new Date(nowMs), zone, locale).map((row) => (
          <a
            key={row.id}
            className={row.urgent ? "home-item home-item-urgent" : "home-item"}
            href={row.link}
          >
            <span className="home-item-meta">
              {row.areaKey ? <Chip className="home-area">{t(row.areaKey)}</Chip> : null}
              <span className="home-item-time">{t(row.time.key, row.time.params)}</span>
            </span>
            <span className="home-item-title">{row.title}</span>
            <span className="home-item-cta">{t(row.ctaKey)}</span>
          </a>
        ))}
      </ScrollArea>
    );
  }
  return (
    <Card className="home-card home-todo">
      <div className="home-head">
        <h2>{t("home.todo.title")}</h2>
        <span className="home-head-side">
          {todo.status === "ready" ? (
            <Chip className="home-late">
              {t(todo.data.length === 1 ? "home.todo.count_one" : "home.todo.count", {
                count: todo.data.length,
              })}
            </Chip>
          ) : null}
          <a href="/todo">{t("home.todo.view")}</a>
        </span>
      </div>
      {body}
    </Card>
  );
}
