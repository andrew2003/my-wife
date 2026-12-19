import { CategoryKindSchema, PrioritySchema } from "@my-wife/contracts";
import type { CategoryWriteRequest, CycleWriteRequest } from "@my-wife/contracts";
import type { KeyboardEvent } from "react";
import {
  accountOptions,
  CATEGORY_CODE_MAX_LENGTH,
  categoryLines,
  CYCLE_KEYS,
  cycleRange,
  isLocked,
  nextCycleRange,
  problemMessage,
  SHEET_TABS,
  totals,
  weekRange,
  weekTag,
  type CycleKey,
  type Message,
  type PlanProblem,
  type SheetData,
  type SheetTab,
} from "../lib/budget-sheet";
import { translate, type Locale } from "../lib/i18n";
import { digitsOnly, formatVnd } from "../lib/money-input";
import { ScreenState, stateKeys } from "./screen-state";
import { ScrollArea, Tabs } from "./ui";

const P = "budget.sheet";
const STATE_KEYS = stateKeys("budget.sheet");
const NEXT_KEYS = stateKeys("budget.sheet", { empty: "budget.sheet.next_empty" });

export type BudgetSheetStatus = "loading" | "ready" | "empty" | "no_next" | "error";

export interface BudgetSheetViewProps {
  locale: Locale;
  status: BudgetSheetStatus;
  tab: SheetTab;
  cycle: CycleKey;
  /** First day and length of the current cycle, for the two cycle pills. */
  current: { firstDay: string; weeks: number } | null;
  data: SheetData | null;
  /** Problems of the shown plan; null when they could not be read. */
  problems: PlanProblem[] | null;
  /** Ids of the category rows that are open for editing. */
  openRows: ReadonlySet<string>;
  /** Bumped after a field was written, so the field shows the stored value again. */
  revisions: Record<string, number>;
  busy: boolean;
  note: Message | null;
  errorKey: string | null;
  onTab: (tab: SheetTab) => void;
  onCycle: (cycle: CycleKey) => void;
  onToggleRow: (id: string) => void;
  onCycleWrite: (req: CycleWriteRequest, field: string) => void;
  onCategoryWrite: (req: CategoryWriteRequest, field: string) => void;
  onRetry: () => void;
  /** The accounts, rules and transfer panels, which hold their own data. */
  panels?: Partial<Record<"accounts" | "rules" | "transfers", React.ReactNode>>;
  /** Shown under the tabs: the signing box of the next cycle. */
  footer?: React.ReactNode;
}

const blurOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
  if (event.key === "Enter") event.currentTarget.blur();
};

/** A field that is written when the user leaves it with another text than the stored one. */
export function TextField(props: {
  value: string;
  revision: number;
  label?: string;
  disabled: boolean;
  clean?: (text: string) => string;
  numeric?: boolean;
  type?: "text" | "date";
  onCommit: (text: string) => void;
}) {
  const { value, clean } = props;
  return (
    <input
      key={`${value}:${props.revision}`}
      className="bsheet-in"
      type={props.type ?? "text"}
      inputMode={props.numeric ? "numeric" : undefined}
      autoComplete="off"
      aria-label={props.label}
      disabled={props.disabled}
      defaultValue={value}
      onInput={(e) => {
        if (clean) e.currentTarget.value = clean(e.currentTarget.value);
      }}
      onKeyDown={blurOnEnter}
      onBlur={(e) => {
        const typed = e.currentTarget.value;
        // An emptied number is not a 0 and no date is not a date: the stored value comes back.
        if (typed === "" && (props.numeric || props.type === "date")) e.currentTarget.value = value;
        else if (typed !== value) props.onCommit(typed);
      }}
    />
  );
}

const cleanCode = (text: string) =>
  text
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, CATEGORY_CODE_MAX_LENGTH);

/** The budget sheet of the `BudgetSheet` artboard: shell, cycle and weeks, categories. */
export function BudgetSheetView(props: BudgetSheetViewProps) {
  const { locale, status, tab, cycle, current, data, problems, revisions, busy } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const revision = (field: string) => revisions[field] ?? 0;

  const pills = current ? (
    <div role="group" aria-label={t(`${P}.cycle_label`)} className="bsheet-cycles">
      {CYCLE_KEYS.map((key) => (
        <button
          key={key}
          type="button"
          className="bsheet-pill"
          aria-pressed={key === cycle}
          onClick={() => props.onCycle(key)}
        >
          {t(`${P}.cycle.${key}`, {
            range: (key === "current" ? cycleRange : nextCycleRange)(
              current.firstDay,
              current.weeks,
            ),
          })}
        </button>
      ))}
    </div>
  ) : null;

  const shell = (children: React.ReactNode) => (
    <div className="bsheet">
      <a className="bsheet-back" href="/budget">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
        {t(`${P}.back`)}
      </a>
      <div className="bsheet-head">
        <h1>{t(`${P}.title`)}</h1>
        {pills}
      </div>
      <p className="bsheet-muted bsheet-help">{t(`${P}.help`)}</p>
      {children}
    </div>
  );

  if (status === "loading") {
    return shell(<ScreenState locale={locale} kind="loading" keys={STATE_KEYS} height="24rem" />);
  }
  if (status === "empty") {
    return shell(<ScreenState locale={locale} kind="empty" keys={STATE_KEYS} />);
  }
  if (status === "no_next") {
    return shell(<ScreenState locale={locale} kind="empty" keys={NEXT_KEYS} />);
  }
  if (status === "error" || !data) {
    return shell(
      <ScreenState locale={locale} kind="error" keys={STATE_KEYS} onRetry={props.onRetry} />,
    );
  }

  const sheet = data.cycle;
  const sums = totals(data);
  const weeks = sheet.weeks;
  const locked = isLocked(data);
  const even = sheet.weekSplit === "even";
  const range = cycleRange(sheet.firstDay, weeks);
  // The artboard spells the number of weeks; longer cycles fall back to digits.
  const numberWord = (n: number) => {
    const key = `${P}.number.${n}`;
    return t(key) === key ? String(n) : t(key);
  };
  const word = numberWord(weeks);

  /** The gold note; the number of other weeks is spelled inside the sentence. */
  const noteText = ({ key, params }: Message) => {
    const others = params?.others;
    if (typeof others !== "number") return t(key, params);
    return t(others === 1 ? `${key}_one` : key, {
      ...params,
      others: numberWord(others).toLocaleLowerCase(locale),
    });
  };

  /** The status line under a tile, the pill of a panel: what is left or over the total. */
  const gapText = (amount: number) =>
    amount < sums.totalVnd
      ? t(`${P}.tile.left`, { amount: formatVnd(sums.totalVnd - amount) })
      : t(`${P}.tile.over`, { amount: formatVnd(amount - sums.totalVnd) });
  const tiles = [
    {
      key: "weeks",
      label: t(`${P}.tile.weeks`, { weeks }),
      value: sums.weeksSum,
      ok: sums.weeksOk,
      status: sums.weeksSum === sums.totalVnd ? t(`${P}.tile.matches`) : gapText(sums.weeksSum),
    },
    {
      key: "categories",
      label: t(`${P}.tile.categories`),
      value: sums.categoriesSum,
      ok: sums.categoriesOk,
      status:
        sums.categoriesSum !== sums.totalVnd
          ? gapText(sums.categoriesSum)
          : t(sums.categoriesOk ? `${P}.tile.matches` : `${P}.tile.no_amount`),
    },
    {
      key: "accounts",
      label: t(`${P}.tile.accounts`),
      value: sums.accountsSum,
      ok: sums.accountsOk,
      status: sums.unassigned
        ? t(`${P}.tile.unassigned`, { count: sums.unassigned })
        : t(sums.accountsSum === sums.totalVnd ? `${P}.tile.matches` : `${P}.tile.see_categories`),
    },
  ];

  const checkText = (kind: "weeks" | "categories", amount: number) => {
    const key = amount === sums.totalVnd ? "match" : amount < sums.totalVnd ? "left" : "over";
    return t(`${P}.${kind}_check.${key}`, {
      weeks: word,
      sum: formatVnd(amount),
      amount: formatVnd(Math.abs(sums.totalVnd - amount)),
    });
  };

  const panelHead = (title: string) => (
    <div className="bsheet-card-head">
      <h2>{title}</h2>
      {locked && (cycle === "current" || sheet.signedAt) ? (
        <span className="bsheet-locked">
          <span>{t(`${P}.locked_status`)}</span>
          {cycle === "current" ? (
            <button type="button" className="bsheet-btn" onClick={() => props.onCycle("next")}>
              {t(`${P}.edit_next`)}
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  );

  const cyclePanel = () => (
    <section className="bsheet-card">
      {panelHead(t(`${P}.cycle_panel.title`))}
      <label className="bsheet-lab bsheet-total">
        {t(`${P}.cycle_panel.total`)}
        <TextField
          value={String(sheet.totalVnd)}
          revision={revision("total")}
          numeric
          clean={digitsOnly}
          disabled={locked}
          onCommit={(text) =>
            props.onCycleWrite({ field: "totalVnd", value: Number(text) }, "total")
          }
        />
      </label>
      <div role="group" aria-label={t(`${P}.split.label`, { weeks })} className="bsheet-row">
        {(["even", "manual"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            className="bsheet-chip"
            aria-pressed={sheet.weekSplit === mode}
            disabled={locked || busy}
            onClick={() => {
              if (mode !== sheet.weekSplit) {
                props.onCycleWrite({ field: "weekSplit", value: mode }, "split");
              }
            }}
          >
            {t(`${P}.split.${mode}`, { weeks })}
          </button>
        ))}
      </div>
      <span className="bsheet-muted bsheet-small">
        {t(`${P}.split_note.${sheet.weekSplit}`, { weeks: word })}
      </span>
      <div className="bsheet-weeks">
        {sheet.weekLimitsVnd.map((limit, i) => {
          const week = i + 1;
          const tag = weekTag(sheet, week);
          return (
            <div key={week} className="bsheet-week" data-zero={limit === 0}>
              <div className="bsheet-week-head">
                <span>{t(`${P}.week.name`, { week })}</span>
                <span className="bsheet-tag" data-tag={tag}>
                  {t(`${P}.week.tag.${tag}`)}
                </span>
              </div>
              <span className="bsheet-muted bsheet-dates">{weekRange(sheet.firstDay, week)}</span>
              {even ? (
                <div className="bsheet-lab">
                  {t(`${P}.week.limit_even`)}
                  <span className="bsheet-figure">{formatVnd(limit)}</span>
                </div>
              ) : (
                <label className="bsheet-lab">
                  {t(`${P}.week.limit_manual`)}
                  <TextField
                    value={String(limit)}
                    revision={revision(`week-${week}`)}
                    numeric
                    clean={digitsOnly}
                    disabled={locked}
                    onCommit={(text) =>
                      props.onCycleWrite(
                        { field: "weekLimitVnd", weekIndex: week, value: Number(text) },
                        `week-${week}`,
                      )
                    }
                  />
                </label>
              )}
            </div>
          );
        })}
      </div>
      <div className="bsheet-row">
        <span role="status" className="bsheet-check" data-ok={sums.weeksOk}>
          {sums.totalVnd <= 0 ? t(`${P}.weeks_check.no_total`) : checkText("weeks", sums.weeksSum)}
        </span>
        {!even && !locked && sums.weeksSum < sums.totalVnd ? (
          <button
            type="button"
            className="bsheet-btn"
            disabled={busy}
            onClick={() =>
              props.onCycleWrite({ field: "moveRest", weekIndex: weeks }, `week-${weeks}`)
            }
          >
            {t(`${P}.move_rest`, { week: weeks })}
          </button>
        ) : null}
      </div>
    </section>
  );

  const categoriesPanel = () => {
    const rows = categoryLines(data);
    const accounts = accountOptions(data);
    return (
      <section className="bsheet-card">
        {panelHead(t(`${P}.categories.title`))}
        <span className="bsheet-muted bsheet-small">{t(`${P}.categories.help`)}</span>
        {data.fixedCostsNote ? (
          <div className="bsheet-gold">
            {t(`${P}.categories.fixed_costs`, { note: data.fixedCostsNote })}
          </div>
        ) : null}
        <ScrollArea
          label={t(`${P}.categories.table_label`)}
          maxHeight="420px"
          className="bsheet-table"
        >
          <div className="bsheet-tr bsheet-th">
            {(["name", "code", "priority", "kind", "amount", "account"] as const).map((column) => (
              <span key={column}>{t(`${P}.column.${column}`)}</span>
            ))}
            <span />
            <span />
          </div>
          {rows.map((row) => {
            const open = !locked && props.openRows.has(row.id);
            const set = (field: string, value: string | number | null) =>
              props.onCategoryWrite(
                { action: "set", entityId: row.id, field, value },
                `${row.id}:${field}`,
              );
            const rev = (field: string) => revision(`${row.id}:${field}`);
            return (
              <div key={row.id} className="bsheet-tr">
                <TextField
                  label={t(`${P}.column.name`)}
                  value={row.name}
                  revision={rev("name")}
                  disabled={!open}
                  onCommit={(text) => set("name", text)}
                />
                <TextField
                  label={t(`${P}.column.code_label`)}
                  value={row.shortCode}
                  revision={rev("shortCode")}
                  clean={cleanCode}
                  disabled={!open}
                  onCommit={(text) => set("shortCode", text)}
                />
                <select
                  key={`priority:${row.priority}:${rev("priority")}`}
                  className="bsheet-in"
                  aria-label={t(`${P}.column.priority`)}
                  disabled={!open}
                  defaultValue={row.priority}
                  onChange={(e) => set("priority", e.target.value)}
                >
                  {PrioritySchema.options.map((p) => (
                    <option key={p} value={p}>
                      {t(`${P}.priority.${p}`)}
                    </option>
                  ))}
                </select>
                <select
                  key={`kind:${row.kind}:${rev("kind")}`}
                  className="bsheet-in"
                  aria-label={t(`${P}.column.kind`)}
                  disabled={!open}
                  defaultValue={row.kind}
                  onChange={(e) => set("kind", e.target.value)}
                >
                  {CategoryKindSchema.options.map((k) => (
                    <option key={k} value={k}>
                      {t(`${P}.kind.${k}`)}
                    </option>
                  ))}
                </select>
                <TextField
                  label={t(`${P}.column.amount_label`)}
                  value={String(row.amountVnd)}
                  revision={rev("cycleLimitVnd")}
                  numeric
                  clean={digitsOnly}
                  disabled={!open}
                  onCommit={(text) => set("cycleLimitVnd", Number(text))}
                />
                <select
                  key={`account:${row.accountId}:${rev("bankAccountId")}`}
                  className="bsheet-in"
                  aria-label={t(`${P}.column.account`)}
                  disabled={!open}
                  defaultValue={row.accountId}
                  onChange={(e) => set("bankAccountId", e.target.value || null)}
                >
                  <option value="">{t(`${P}.choose_account`)}</option>
                  {accounts.map((a) => (
                    <option key={a.value} value={a.value}>
                      {a.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="bsheet-btn2"
                  aria-pressed={open}
                  disabled={locked}
                  onClick={() => props.onToggleRow(row.id)}
                >
                  {t(open ? `${P}.lock` : `${P}.edit`)}
                </button>
                <button
                  type="button"
                  className="bsheet-btn2 bsheet-delete"
                  disabled={!open || busy}
                  onClick={() =>
                    props.onCategoryWrite({ action: "delete", entityId: row.id }, "delete")
                  }
                >
                  {t(`${P}.delete`)}
                </button>
              </div>
            );
          })}
        </ScrollArea>
        <div className="bsheet-row">
          {locked ? null : (
            <button
              type="button"
              className="bsheet-btn"
              disabled={busy}
              onClick={() => props.onCategoryWrite({ action: "add" }, "add")}
            >
              {t(`${P}.add_category`)}
            </button>
          )}
          {!locked && rows.length > 0 && sums.categoriesSum < sums.totalVnd ? (
            <button
              type="button"
              className="bsheet-btn"
              disabled={busy}
              onClick={() => props.onCategoryWrite({ action: "spreadRemaining" }, "spread")}
            >
              {t(`${P}.spread`, { amount: formatVnd(sums.totalVnd - sums.categoriesSum) })}
            </button>
          ) : null}
          <span role="status" className="bsheet-check" data-ok={sums.categoriesOk}>
            {rows.length === 0
              ? t(`${P}.categories_check.none`)
              : checkText("categories", sums.categoriesSum)}
          </span>
        </div>
        <span className="bsheet-muted bsheet-tiny">{t(`${P}.categories.code_rule`)}</span>
      </section>
    );
  };

  const panel =
    tab === "cycle" ? cyclePanel() : tab === "categories" ? categoriesPanel() : props.panels?.[tab];

  return shell(
    <>
      <div className="bsheet-tiles">
        <section className="bsheet-tile bsheet-hero">
          <span className="bsheet-hero-label">{t(`${P}.hero.label`, { range })}</span>
          <span className="bsheet-hero-total">{formatVnd(sums.totalVnd)}</span>
          <span className="bsheet-small">{t(`${P}.hero.${sheet.weekSplit}`, { weeks })}</span>
        </section>
        {tiles.map((tile) => (
          <section key={tile.key} className="bsheet-tile" data-ok={tile.ok}>
            <span className="bsheet-tile-label">{tile.label}</span>
            <span className="bsheet-tile-value">{formatVnd(tile.value)}</span>
            <span className="bsheet-tile-status">{tile.status}</span>
          </section>
        ))}
      </div>
      <section
        role="status"
        className="bsheet-checks"
        data-ok={problems !== null && problems.length === 0}
      >
        <span className="bsheet-checks-title">
          {problems === null
            ? t(`${P}.checks.error`)
            : problems.length === 0
              ? t(`${P}.checks.ok`)
              : t(`${P}.checks.count`, { count: problems.length })}
        </span>
        {problems === null ? (
          <button type="button" className="bsheet-btn" onClick={props.onRetry}>
            {t(`${P}.retry`)}
          </button>
        ) : null}
        {problems && problems.length > 0 ? (
          <ScrollArea
            label={t(`${P}.checks.list_label`)}
            maxHeight="150px"
            className="bsheet-problems"
          >
            {problems.map((problem, i) => {
              const message = problemMessage(problem, word);
              return (
                <button
                  key={`${problem.code}:${problem.link.entityId}:${i}`}
                  type="button"
                  className="bsheet-problem"
                  onClick={() => props.onTab(problem.link.tab)}
                >
                  <span className="bsheet-where">{t(`${P}.tab.${problem.link.tab}`)}</span>
                  <span>{t(message.key, message.params)}</span>
                </button>
              );
            })}
          </ScrollArea>
        ) : null}
      </section>
      <Tabs
        label={t(`${P}.tabs_label`)}
        value={tab}
        onChange={(id) => props.onTab(id as SheetTab)}
        tabs={SHEET_TABS.map((id) => ({
          id,
          label: t(`${P}.tab.${id}`),
          content:
            id === tab ? (
              <>
                {props.errorKey ? (
                  <div role="alert" className="bsheet-gold bsheet-refused">
                    {t(props.errorKey)}
                  </div>
                ) : null}
                {props.note ? (
                  <div role="status" className="bsheet-gold">
                    {noteText(props.note)}
                  </div>
                ) : null}
                {panel}
              </>
            ) : null,
        }))}
      />
      {props.footer}
    </>,
  );
}
