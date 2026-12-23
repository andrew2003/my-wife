import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The test environment has no DOM, so React hooks are replaced by a tiny runtime that
 * re-renders the real BudgetUnusualScreen on state changes and runs effects after render.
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
  const memo = (make: () => unknown, deps: unknown[]) => {
    const i = rt.cursor++;
    const prev = rt.slots[i] as { value: unknown; deps: unknown[] } | undefined;
    if (!prev || changed(prev.deps, deps)) rt.slots[i] = { value: make(), deps };
    return (rt.slots[i] as { value: unknown }).value;
  };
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
    useMemo: memo,
    useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: (fn: () => void, deps?: unknown[]) => {
      const i = rt.effectCursor++;
      if (changed(rt.deps[i], deps)) rt.pending.push(fn);
      rt.deps[i] = deps;
    },
  };
});

const api = vi.hoisted(() => ({ loadUnusual: vi.fn(), runCommand: vi.fn() }));
vi.mock("../lib/budget-unusual", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/budget-unusual")>()),
  ...api,
}));

import { BudgetUnusualScreen } from "../components/budget-unusual-screen";
import type { BudgetUnusualViewProps } from "../components/budget-unusual-view";

const GAP_CHANGED = "budget.unusual.error.gap_changed";
const gap = (id: string, gapVnd: number) => ({
  id,
  kind: "missing_receipt",
  subjectRef: `account:${id}`,
  missingReceipt: {
    bankAccountId: "a1",
    gapVnd,
    takenAt: "2026-11-28T01:00:00.000Z",
    suggestedCategoryId: null,
  },
});
const ready = (...anomalies: unknown[]) => ({
  status: "ready",
  zone: "UTC",
  overview: { categories: [], bankAccounts: [], anomalies },
});

const flush = () => new Promise((r) => setTimeout(r, 0));

async function mount() {
  let current: unknown;
  const run = () => {
    rt.cursor = 0;
    rt.effectCursor = 0;
    current = BudgetUnusualScreen({ locale: "en" });
    for (const effect of rt.pending.splice(0)) effect();
  };
  rt.render = run;
  run();
  await flush();
  const props = () => (current as { props: BudgetUnusualViewProps }).props;
  return {
    props,
    /** Presses the first button of the row. */
    answer: async (id: string) => {
      const row = props().rows.find((r) => r.id === id)!;
      props().onRun(row, row.actions[0]!);
      await flush();
    },
    amounts: () => props().rows.map((r) => [r.id, r.amount]),
  };
}

describe("BudgetUnusualScreen after a gap that grew", () => {
  beforeEach(() => {
    rt.slots = [];
    rt.deps = [];
    rt.pending = [];
    api.loadUnusual.mockReset();
    api.runCommand.mockReset();
    api.runCommand
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, errorKey: GAP_CHANGED });
  });

  async function handleThenRefuse(afterReload: unknown) {
    api.loadUnusual
      .mockResolvedValueOnce(ready(gap("g1", 10_000), gap("g2", 25_000), gap("g3", 30_000)))
      .mockResolvedValueOnce(afterReload);
    const screen = await mount();
    await screen.answer("g1");
    await screen.answer("g2");
    return screen;
  }

  it("keeps the handled row in place and refreshes the open rows", async () => {
    // The service no longer lists g1, g2 grew, g3 is gone and g4 is new.
    const screen = await handleThenRefuse(ready(gap("g2", 40_000), gap("g4", 5_000)));
    expect(screen.amounts()).toEqual([
      ["g1", "−10.000 ₫"],
      ["g2", "−40.000 ₫"],
      ["g4", "−5.000 ₫"],
    ]);
    expect(Object.keys(screen.props().handled)).toEqual(["g1"]);
    expect(screen.props().handled.g1!.key).toBe("budget.unusual.outcome.bank_fee");
    expect(screen.props().errorKeys).toEqual({ g2: GAP_CHANGED });
    expect(screen.props().status).toBe("ready");
    expect(screen.props().busyId).toBeNull();
  });

  it("keeps the handled row when nothing is left open", async () => {
    const screen = await handleThenRefuse({ status: "empty" });
    expect(screen.props().rows.map((r) => r.id)).toEqual(["g1"]);
    expect(screen.props().status).toBe("ready");
  });

  it("keeps the rows on screen when reading the list again fails", async () => {
    const screen = await handleThenRefuse({ status: "error" });
    expect(screen.props().rows.map((r) => r.id)).toEqual(["g1", "g2", "g3"]);
    expect(screen.props().status).toBe("ready");
    expect(screen.props().errorKeys).toEqual({ g2: GAP_CHANGED });
  });
});
