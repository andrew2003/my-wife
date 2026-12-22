"use client";

import { titleParams } from "../lib/home";
import { translate, type Locale } from "../lib/i18n";
import type { Loadable } from "../lib/schedule-screen";
import type { Mode } from "../lib/theme";
import {
  TODO_AREAS,
  todoCounts,
  todoRows,
  type TodoData,
  type TodoFilter,
  type TodoRow,
} from "../lib/todo";
import { Mascot } from "./mascot";
import { Card, ErrorState, ScrollArea, Skeleton } from "./ui";

export interface TodoViewProps {
  locale: Locale;
  todo: Loadable<TodoData>;
  /** Name of the chat channel the digest goes to. */
  channel: string;
  /** `notify.todo_digest_enabled`. */
  digestEnabled: boolean;
  /** `calendar.time_zone`. */
  zone: string;
  /** The browser clock, passed in so the view never reads it. */
  nowMs: number;
  filter: TodoFilter;
  artAvailable: boolean;
  mode?: Mode;
  onFilter: (filter: TodoFilter) => void;
  onRetry: () => void;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;
type ViewProps = TodoViewProps & { t: Translate };

const FILTERS: readonly TodoFilter[] = ["all", ...TODO_AREAS];
const RULES = ["todo.how.1", "todo.how.2", "todo.how.3"];

const areaKey = (area: string) => (area === "all" ? "todo.filter.all" : `home.area.${area}`);

/** Presentational To handle screen of the `Notifications` artboard. */
export function TodoView(props: TodoViewProps) {
  const t: Translate = (key, params) => translate(props.locale, key, params);
  const all = { ...props, t };
  return (
    <div className="todo">
      <h1 className="todo-title">{t("todo.title")}</h1>
      <p className="todo-help">{t("todo.help")}</p>
      <Tiles {...all} />
      <ItemList {...all} />
      <Card className="todo-card todo-how">
        <h2>{t("todo.how.title", { channel: props.channel })}</h2>
        <ol>
          {RULES.map((key) => (
            <li key={key}>{t(key)}</li>
          ))}
        </ol>
        <NextDigestBox {...all} />
      </Card>
    </div>
  );
}

function Tiles({ t, todo, channel }: ViewProps) {
  const data = todo.status === "ready" ? todo.data : null;
  const tiles = [
    { tone: "open", label: t("todo.tile.open"), value: data?.items.length },
    {
      tone: "messaged",
      label: t("todo.tile.messaged", { channel }),
      value: data?.items.filter((item) => item.messagedAt).length,
    },
    { tone: "done", label: t("todo.tile.done"), value: data?.doneTodayCount },
  ];
  return (
    <div className="todo-tiles">
      {tiles.map((tile) => (
        <section key={tile.tone} className={`todo-tile todo-tile-${tile.tone}`}>
          <span className="todo-tile-label">{tile.label}</span>
          {tile.value !== undefined ? (
            <span className="todo-tile-value">{tile.value}</span>
          ) : todo.status === "loading" ? (
            <Skeleton label={t("home.todo.loading")} height="2rem" />
          ) : null}
        </section>
      ))}
    </div>
  );
}

function ItemList(props: ViewProps) {
  const { t, todo } = props;
  let body;
  if (todo.status === "loading") {
    body = <Skeleton label={t("home.todo.loading")} height="16rem" />;
  } else if (todo.status === "error") {
    body = (
      <ErrorState
        title={t("home.todo.error")}
        retryLabel={t("home.retry")}
        onRetry={props.onRetry}
      />
    );
  } else {
    body = <Filtered {...props} data={todo.data} />;
  }
  return <Card className="todo-card">{body}</Card>;
}

function Filtered(props: ViewProps & { data: TodoData }) {
  const { t, data, filter } = props;
  const counts = todoCounts(data.items);
  const rows = todoRows(data.items, new Date(props.nowMs), props.zone, props.locale).filter(
    (row) => filter === "all" || row.area === filter,
  );
  return (
    <>
      <div className="todo-filters" role="group" aria-label={t("todo.filter.label")}>
        {FILTERS.map((id) => (
          <button
            key={id}
            type="button"
            className="todo-filter"
            aria-pressed={id === filter}
            onClick={() => props.onFilter(id)}
          >
            {`${t(areaKey(id))} · ${counts[id]}`}
          </button>
        ))}
      </div>
      <ScrollArea label={t("todo.list_label")} maxHeight="400px" className="todo-list">
        {rows.map((row) => (
          <Row key={row.id} row={row} t={t} />
        ))}
        {rows.length === 0 ? (
          <div className="todo-empty">
            <span className="todo-chibi">
              <Mascot
                artKey="chibi-joy"
                size="small"
                alt=""
                available={props.artAvailable}
                {...(props.mode ? { mode: props.mode } : {})}
              />
            </span>
            <span>{t("todo.empty")}</span>
          </div>
        ) : null}
      </ScrollArea>
    </>
  );
}

function Row({ row, t }: { row: TodoRow; t: Translate }) {
  return (
    <div className={row.urgent ? "todo-row todo-row-urgent" : "todo-row"}>
      <span className="todo-row-text">
        <span className="todo-row-meta">
          {row.area ? <span className="todo-area">{t(areaKey(row.area))}</span> : null}
          <span className="todo-since">{t("todo.since", { time: row.since })}</span>
        </span>
        <span className="todo-row-title">{row.title}</span>
        {row.detail ? <span className="todo-detail">{row.detail}</span> : null}
        {row.chip ? (
          <span className={`todo-bot todo-bot-${row.chip.tone}`}>{row.chip.text}</span>
        ) : null}
      </span>
      <a className="todo-go" href={row.link}>
        {row.cta}
      </a>
    </div>
  );
}

/** Says nothing while the list is unknown, or when the digest is off and none would be sent. */
function NextDigestBox({ t, todo, digestEnabled }: ViewProps) {
  if (todo.status !== "ready") return null;
  const next = todo.data.nextDigest;
  if (!next && !digestEnabled) return null;
  return (
    <div className="todo-next">
      <span className="todo-next-label">{t("todo.next.label")}</span>
      <span className="todo-next-text">
        {next
          ? t("todo.next.message", {
              message: t(next.message.key, titleParams(next.message.params)),
            })
          : t("todo.next.none")}
      </span>
    </div>
  );
}
