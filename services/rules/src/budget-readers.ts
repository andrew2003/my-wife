/**
 * What `rules` reads from `budget` to issue a penalty: the payment code, the `want` categories
 * with an unspent limit and the penalty savings account. They come from budget `GET
 * /budget/overview` (the cycle in force), or for any other cycle from `GET /budget/cycles/:id`
 * (ADR 0090). A failed read, or a category budget does not hold, throws so the event stays
 * queued: a made-up code or an empty want list would be wrong money data. A cycle budget answers
 * 404 for throws `CycleNotFoundError`, which no retry can fix, so the event is set aside at once.
 */
import { CommitmentContractSchema } from "@my-wife/contracts";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { ContractSummary, SigningGate } from "./contract";
import type { PenaltyServiceDeps } from "./penalty";
import { normalizeMemo } from "./penalty";

type OverviewData = {
  cycle: { id: string; sequence: number };
  bankAccounts: { code: string; kind: string; accountNumberMasked: string }[];
  categories: {
    category: {
      id: string;
      name?: string;
      shortCode: string;
      priority: string;
      wantOrder: number | null;
    };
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
> & {
  /** Names by category id across the running cycle and the earlier ones; unknown ids are left out. */
  readCategoryNames: (
    userId: string,
    categoryIds: readonly string[],
  ) => Promise<Record<string, string>>;
  /**
   * The unlock date `budget` set for the user's penalty savings by default (`GET
   * /budget/sample-cycle`); undefined when budget has no cycle or holds no date.
   */
  readDefaultSavingsUnlock: (
    userId: string,
  ) => Promise<ContractSummary["penaltySavingsUnlock"] | undefined>;
  /**
   * Length of a cycle, the next draft included (`GET /budget/cycles/:id`); undefined when budget
   * does not hold the cycle.
   */
  readSignedCycleWeeks: (userId: string, cycleId: string) => Promise<number | undefined>;
};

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
  async function getJson<T>(userId: string, path: string): Promise<T | null> {
    const res = await fetchWithPolicy(
      `${opts.budgetUrl()}${path}`,
      { headers: { "x-user-id": userId } },
      { idempotent: true, fetchFn: opts.fetchFn },
    );
    const body = (res.ok ? await res.json().catch(() => null) : null) as {
      ok?: boolean;
      data?: T;
    } | null;
    return body?.ok && body.data ? body.data : null;
  }
  return {
    readSignedCycleWeeks: async (userId, cycleId) => {
      const res = await fetchWithPolicy(
        `${opts.budgetUrl()}/budget/cycles/${encodeURIComponent(cycleId)}`,
        { headers: { "x-user-id": userId } },
        { idempotent: true, fetchFn: opts.fetchFn },
      );
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { cycle?: { weeks?: unknown } };
        error?: { code?: string };
      } | null;
      if (res.status === 404 && body?.error?.code === "budget.cycle_not_found") return undefined;
      const weeks = res.ok && body?.ok ? body.data?.cycle?.weeks : undefined;
      if (typeof weeks !== "number" || !Number.isSafeInteger(weeks) || weeks < 1) {
        throw new Error(`budget cycle unavailable (${res.status})`);
      }
      return weeks;
    },
    readDefaultSavingsUnlock: async (userId) => {
      const res = await fetchWithPolicy(
        `${opts.budgetUrl()}/budget/sample-cycle`,
        { headers: { "x-user-id": userId } },
        { idempotent: true, fetchFn: opts.fetchFn },
      );
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { penaltySavingsUnlock?: unknown };
        error?: { code?: string };
      } | null;
      if (res.status === 404 && body?.error?.code === "budget.cycle_not_found") return undefined;
      if (!res.ok || !body?.ok || !body.data) {
        throw new Error(`budget cycle unavailable (${res.status})`);
      }
      const found = body.data.penaltySavingsUnlock;
      return found === undefined
        ? undefined
        : CommitmentContractSchema.shape.summary.shape.penaltySavingsUnlock.parse(found);
    },
    readCategoryNames: async (userId, categoryIds) => {
      const names: Record<string, string> = {};
      const missing = () => categoryIds.filter((id) => !(id in names));
      const take = (cats: { category: { id: string; name?: string } }[]) => {
        for (const c of cats) {
          if (c.category.name && categoryIds.includes(c.category.id)) {
            names[c.category.id] = c.category.name;
          }
        }
      };
      if (categoryIds.length === 0) return names;
      const current = await overview(userId);
      take(current.categories);
      // Category ids are per cycle: look through earlier cycles, newest first, until all are named.
      if (missing().length > 0) {
        const history = await getJson<{ items: { cycleId: string }[] }>(
          userId,
          "/budget/history/cycles?page=1&pageSize=100",
        );
        for (const item of history?.items ?? []) {
          if (missing().length === 0) break;
          if (item.cycleId === current.cycle.id) continue;
          const cycle = await getJson<{
            categories: { category: { id: string; name?: string } }[];
          }>(userId, `/budget/cycles/${encodeURIComponent(item.cycleId)}`);
          take(cycle?.categories ?? []);
        }
      }
      return names;
    },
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

/**
 * Budget's plan and account checks around a signature (`/internal/cycle-sign`, ADR 0129). Kept
 * apart from the readers: it is the one call to budget that changes something there.
 */
export function createSigningGate(opts: {
  budgetUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
}): SigningGate {
  async function cycleSign(userId: string, step: "begin" | "end", payload: object) {
    // Never retried: every `begin` that budget accepts takes its own lock.
    const res = await fetchWithPolicy(
      `${opts.budgetUrl()}/internal/cycle-sign/${step}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": userId },
        body: JSON.stringify(payload),
      },
      { fetchFn: opts.fetchFn },
    );
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: { code?: string; details?: Record<string, unknown> };
    } | null;
    return { status: res.status, body };
  }
  return {
    begin: async (userId, cycleId) => {
      const { status, body } = await cycleSign(userId, "begin", { cycleId });
      if (status === 200 && body?.ok) return undefined;
      const { code, details } = body?.error ?? {};
      if (!code?.startsWith("budget."))
        throw new Error(`budget sign check unavailable (${status})`);
      return { status, code, ...(details ? { details } : {}) };
    },
    end: async (userId, cycleId, contract) => {
      const { status, body } = await cycleSign(userId, "end", {
        cycleId,
        contract: contract ?? null,
      });
      if (status !== 200 || !body?.ok) throw new Error(`budget sign report failed (${status})`);
    },
  };
}
