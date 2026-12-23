import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The test environment has no DOM, so React hooks are replaced by a tiny runtime that
 * re-renders the real BudgetHistoryScreen on state changes and runs effects after render.
 */
const rt = vi.hoisted(() => ({
  slots: [] as unknown[],
  deps: [] as (unknown[] | undefined)[],
  pending: [] as (() => void)[],
  cursor: 0,
  effectCursor: 0,
  render: () => {},
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const changed = (prev: unknown[] | undefined, next: unknown[] | undefined) =>
    !prev || !next || next.some((d, k) => d !== prev[k]);
  return {
    ...actual,
    useState: (init: unknown) => {
      const i = rt.cursor++;
      if (!(i in rt.slots)) rt.slots[i] = init;
      const set = (v: unknown) => {
        rt.slots[i] = typeof v === "function" ? v(rt.slots[i]) : v;
        rt.render();
      };
      return [rt.slots[i], set];
    },
    useRef: (init: unknown) => {
      const i = rt.cursor++;
      if (!(i in rt.slots)) rt.slots[i] = { current: init };
      return rt.slots[i];
    },
    useCallback: (fn: unknown, deps: unknown[]) => {
      const i = rt.cursor++;
      const prev = rt.slots[i] as { fn: unknown; deps: unknown[] } | undefined;
      if (!prev || changed(prev.deps, deps)) rt.slots[i] = { fn, deps };
      return (rt.slots[i] as { fn: unknown }).fn;
    },
    useEffect: (fn: () => void, deps?: unknown[]) => {
      const i = rt.effectCursor++;
      if (changed(rt.deps[i], deps)) rt.pending.push(fn);
      rt.deps[i] = deps;
    },
  };
});

import { BudgetHistoryScreen } from "../components/budget-history-screen";
import type { BudgetHistoryViewProps } from "../components/budget-history-view";
import type { HistoryMode } from "../lib/budget-history";

const CYCLE = "c3000000-0000-4000-8000-000000000003";
const shared = {
  cycleId: CYCLE,
  firstDay: "2026-10-19",
  plannedVnd: 10_000_000,
  spentVnd: 9_000_000,
  overLimitVnd: 0,
  penaltyVnd: 0,
  faultPoints: 0,
  faultPenaltyVnd: 0,
  categories: [],
};
const cycle = {
  ...shared,
  sequence: 3,
  lastDay: "2026-11-15",
  state: "closed",
  trial: false,
  weeks: 4,
  weeksClosed: 4,
  cleanWeeks: 2,
};
const week = { ...shared, cycleSequence: 3, weekIndex: 1 };

const reply = (items: unknown[]) =>
  new Response(
    JSON.stringify({ ok: true, data: { items, total: items.length, page: 1, pageSize: 100 } }),
  );

/** Answers of the week route are held back while `holdWeeks` is set. */
let holdWeeks = false;
let release: (() => void)[] = [];

async function fakeFetch(url: string) {
  if (url.includes("/history/cycles")) return reply([cycle]);
  if (url.includes("/history/weeks")) {
    if (holdWeeks) await new Promise<void>((resolve) => release.push(resolve));
    return reply([week]);
  }
  return new Response("{}", { status: 500 });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function mount(initial: HistoryMode) {
  let mode = initial;
  let view!: BudgetHistoryViewProps;
  const run = () => {
    rt.cursor = 0;
    rt.effectCursor = 0;
    view = BudgetHistoryScreen({ locale: "en", mode, onMode: () => {} })
      .props as BudgetHistoryViewProps;
    for (const effect of rt.pending.splice(0)) effect();
  };
  rt.render = run;
  run();
  return {
    view: () => view,
    titles: () => view.rows.map((row) => row.titleKey),
    setMode(next: HistoryMode) {
      mode = next;
      run();
    },
  };
}

describe("BudgetHistoryScreen mode switch", () => {
  beforeEach(() => {
    rt.slots = [];
    rt.deps = [];
    rt.pending = [];
    holdWeeks = false;
    release = [];
    vi.stubGlobal("fetch", fakeFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("goes from weeks to cycles without listing weeks as cycles", async () => {
    const screen = mount("week");
    await flush();
    expect(screen.titles()).toEqual(["budget.history.week.title"]);

    screen.setMode("cycle");
    expect(screen.view().status).toBe("loading");
    expect(screen.view().rows).toEqual([]);
    await flush();
    expect(screen.titles()).toEqual(["budget.history.cycle.title"]);
  });

  it("goes from cycles to weeks the same way", async () => {
    const screen = mount("cycle");
    await flush();
    screen.setMode("week");
    expect(screen.view().rows).toEqual([]);
    await flush();
    expect(screen.titles()).toEqual(["budget.history.week.title"]);
  });

  it("ignores a late answer of the mode that was left", async () => {
    holdWeeks = true;
    const screen = mount("week");
    screen.setMode("cycle");
    await flush();
    release.forEach((resolve) => resolve());
    await flush();
    expect(screen.view().status).toBe("ready");
    expect(screen.titles()).toEqual(["budget.history.cycle.title"]);
  });
});
