/**
 * What `rules` reads from `budget` to issue a penalty: the payment code, the `want` categories
 * with an unspent limit and the penalty savings account. They come from budget `GET
 * /budget/overview` (the cycle in force). A failed read, or a cycle or category budget does not
 * hold, throws so the event stays queued: a made-up code or an empty want list would be wrong
 * money data.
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

export type BudgetReaders = Required<
  Pick<PenaltyServiceDeps, "resolveTransferCode" | "readWantList" | "isPenaltySavingsAccount">
>;

export function createBudgetReaders(opts: {
  budgetUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
  /** Receives a warning when a cycle is not the one in force; never given secrets. */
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
  async function ofCycle(userId: string, cycleId: string): Promise<OverviewData> {
    const data = await overview(userId);
    if (data.cycle.id !== cycleId) {
      opts.warn?.("cycle not readable", { cycleId });
      throw new Error("budget does not hold the penalty's cycle");
    }
    return data;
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
