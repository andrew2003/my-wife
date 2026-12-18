/**
 * What `rules` reads from `budget` to issue a penalty: the payment code, the `want` categories
 * with an unspent limit and the penalty savings account. They come from budget `GET
 * /budget/overview` (the cycle in force), or for any other cycle from `GET /budget/cycles/:id`
 * (ADR 0090). A failed read, or a category budget does not hold, throws so the event stays
 * queued: a made-up code or an empty want list would be wrong money data. A cycle budget answers
 * 404 for throws `CycleNotFoundError`, which no retry can fix, so the event is set aside at once.
 */
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { PenaltyServiceDeps } from "./penalty";
import { normalizeMemo } from "./penalty";

type OverviewData = {
  cycle: { id: string; sequence: number };
  bankAccounts: { code: string; kind: string; accountNumberMasked: string }[];
  categories: {
    category: { id: string; shortCode: string; priority: string; wantOrder: number | null };
    remainingVnd: number;
  }[];
};

/** The cycle of a penalty as budget holds it; a closed cycle has no current week. */
type CycleData = {
  cycle: { id: string; sequence: number };
  categories: {
    category: { id: string; shortCode: string; priority: string; wantOrder: number | null };
    remainingVnd: number;
  }[];
};

/** Budget has no such cycle for the user. Retrying cannot change that. */
export class CycleNotFoundError extends Error {
  constructor(readonly cycleId: string) {
    super("budget does not hold the penalty's cycle");
  }
}

export type BudgetReaders = Required<
  Pick<PenaltyServiceDeps, "resolveTransferCode" | "readWantList" | "isPenaltySavingsAccount">
>;

export function createBudgetReaders(opts: {
  budgetUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
  /** Receives a warning when budget does not know a cycle; never given secrets. */
  warn?: (message: string, fields: { cycleId: string }) => void;
}): BudgetReaders {
  async function overview(userId: string): Promise<OverviewData> {
    const res = await fetchWithPolicy(
      `${opts.budgetUrl()}/budget/overview`,
      { headers: { "x-user-id": userId } },
      { idempotent: true, fetchFn: opts.fetchFn },
    );
    const body = (res.ok ? await res.json() : null) as { ok?: boolean; data?: OverviewData } | null;
    if (!body?.ok || !body.data) throw new Error(`budget overview unavailable (${res.status})`);
    return body.data;
  }
  async function ofCycle(userId: string, cycleId: string): Promise<CycleData> {
    const current = await overview(userId);
    if (current.cycle.id === cycleId) return current;
    // Not the cycle in force: read it by id. Only a typed 404 means the cycle does not exist.
    const res = await fetchWithPolicy(
      `${opts.budgetUrl()}/budget/cycles/${encodeURIComponent(cycleId)}`,
      { headers: { "x-user-id": userId } },
      { idempotent: true, fetchFn: opts.fetchFn },
    );
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      data?: {
        cycle: CycleData["cycle"];
        categories: {
          category: CycleData["categories"][number]["category"];
          cycleRemainingVnd: number;
        }[];
      };
      error?: { code?: string };
    } | null;
    if (res.status === 404 && body?.error?.code === "budget.cycle_not_found") {
      opts.warn?.("cycle not found", { cycleId });
      throw new CycleNotFoundError(cycleId);
    }
    if (!res.ok || !body?.ok || !body.data) {
      throw new Error(`budget cycle unavailable (${res.status})`);
    }
    return {
      cycle: body.data.cycle,
      categories: body.data.categories.map((c) => ({
        category: c.category,
        remainingVnd: c.cycleRemainingVnd,
      })),
    };
  }
  return {
    resolveTransferCode: async (userId, ref) => {
      const data = await ofCycle(userId, ref.cycleId);
      const found = data.categories.find((c) => c.category.id === ref.categoryId);
      if (!found) throw new Error("budget does not hold the penalty's category");
      const sequence = String(data.cycle.sequence).padStart(2, "0");
      // Same shape as budget's `issuePenaltyCode`; only budget decides the cycle and the code.
      return `MW-PH-C${sequence}W${ref.weekIndex}-${found.category.shortCode.toUpperCase()}`;
    },
    readWantList: async (userId, ref) => {
      const data = await ofCycle(userId, ref.cycleId);
      return data.categories
        .filter((c) => c.category.priority === "want")
        .sort(
          (a, b) =>
            (a.category.wantOrder ?? Number.MAX_SAFE_INTEGER) -
            (b.category.wantOrder ?? Number.MAX_SAFE_INTEGER),
        )
        .map((c) => ({
          categoryId: c.category.id,
          remainingLimitVnd: Math.max(0, c.remainingVnd),
        }));
    },
    isPenaltySavingsAccount: async (userId, hint) => {
      const data = await overview(userId);
      const wanted = normalizeMemo(hint);
      if (wanted === "") return false;
      return data.bankAccounts.some(
        (a) =>
          a.kind === "penalty_savings" &&
          (normalizeMemo(a.code) === wanted ||
            (/^\d+$/.test(wanted) && a.accountNumberMasked.replace(/\D/g, "").endsWith(wanted))),
      );
    },
  };
}
