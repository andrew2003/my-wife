import type { CategoryWriteRequest, CellRejectReason } from "@my-wife/contracts";
import { CategoryKindSchema, PrioritySchema, UNASSIGNED_ACCOUNT_ID } from "@my-wife/contracts";
import { buildWeekLimits } from "./cycle-plan";
import { planOf, planIsLocked } from "./cycle-sheet";
import type { PlanEdit, SampleBudgetRecord } from "./onboarding";

type Category = SampleBudgetRecord["categories"][number];

/** Default length limit of a category code; the longest code the transfer memo has room for. */
export const DEFAULT_CATEGORY_CODE_MAX_LENGTH = 4;

export interface CategoryWriteContext {
  /** Setting `budget.weekly_limit_rounding_vnd`; the spread rounds down to it. */
  roundingVnd: number;
  newId: () => string;
  /** Locale text of "New category", looked up by the caller. */
  newName: string;
  codeMaxLength?: number;
}

export type CategoryWriteOutcome =
  | {
      status: "applied";
      edit: PlanEdit;
      /** The whole category list after the write. */
      categories: Category[];
      stored: string | number | boolean | null;
      capped: boolean;
      requested: string | number | boolean | null;
    }
  | { status: "rejected"; reason: CellRejectReason; offer?: "next_cycle" }
  | { status: "not_found" }
  | { status: "error"; code: "budget.category_in_use" | "budget.no_categories" };

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const isVnd = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Want categories are ordered top to bottom by their previous order; the rest have none. */
function renumberWants(categories: Category[]): Category[] {
  const wants = categories
    .filter((c) => c.priority === "want")
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (a.c.wantOrder ?? Infinity) - (b.c.wantOrder ?? Infinity) || a.i - b.i)
    .map((x) => x.c.id);
  return categories.map((c) => ({
    ...c,
    wantOrder: c.priority === "want" ? wants.indexOf(c.id) : null,
  }));
}

/**
 * Pure: applies one category write of the budget sheet to a record without changing it. The
 * service, never the web, caps an amount by the room left in the cycle total and splits the rest.
 * While a cycle runs, every field but the name is locked and the user is offered the next cycle.
 */
export function applyCategoryWrite(
  record: SampleBudgetRecord,
  req: CategoryWriteRequest,
  ctx: CategoryWriteContext,
): CategoryWriteOutcome {
  const reject = (reason: CellRejectReason, offer?: "next_cycle"): CategoryWriteOutcome =>
    offer ? { status: "rejected", reason, offer } : { status: "rejected", reason };
  const { state } = record.cycle;
  if (state === "closing" || state === "closed") return reject("past_week");
  const running = planIsLocked(record);
  // A signed draft is itself the next cycle: there is nothing further to offer (Q-CC).
  const lockedNextCycle = () => reject("locked_cell", state === "draft" ? undefined : "next_cycle");
  const plan = planOf(record, ctx.roundingVnd);
  const current = record.categories;

  if (req.action === "set") {
    const target = current.find((c) => c.id === req.entityId);
    if (!target) return { status: "not_found" };
    const { field, value } = req;
    const replace = (patch: Partial<Category>) =>
      current.map((c) => (c.id === target.id ? { ...c, ...patch } : c));
    const applied = (
      categories: Category[],
      edit: PlanEdit,
      stored: string | number | boolean | null,
      capped = false,
    ): CategoryWriteOutcome => ({
      status: "applied",
      edit,
      categories,
      stored,
      capped,
      requested: value,
    });
    const change = (to: string | number): PlanEdit => ({
      kind: "categories_changed",
      categories: [],
      change: {
        action: "set",
        entityId: target.id,
        field,
        from: String((target as unknown as Record<string, unknown>)[field] ?? ""),
        to,
      },
    });
    const withCategories = (categories: Category[], to: string | number) => {
      const edit = change(to);
      if (edit.kind === "categories_changed") edit.categories = categories;
      return applied(categories, edit, to);
    };

    if (field === "name") {
      if (typeof value !== "string" || value.trim() === "") return reject("validation_failed");
      const name = value.trim();
      return applied(
        replace({ name }),
        { kind: "category_name", categoryId: target.id, name },
        name,
      );
    }
    if (field === "cycleLimitVnd") {
      if (!isVnd(value)) return reject("validation_failed");
      if (running) return lockedNextCycle();
      const room = Math.max(
        0,
        plan.totalVnd - sum(current.filter((c) => c !== target).map((c) => c.cycleLimitVnd)),
      );
      const stored = Math.min(value, room);
      return applied(
        replace({ cycleLimitVnd: stored }),
        { kind: "category_limit", categoryId: target.id, limitVnd: stored },
        stored,
        stored !== value,
      );
    }
    if (!["shortCode", "priority", "kind", "bankAccountId"].includes(field)) {
      return reject("validation_failed");
    }
    if (running) return lockedNextCycle();
    if (field === "shortCode") {
      const max = ctx.codeMaxLength ?? DEFAULT_CATEGORY_CODE_MAX_LENGTH;
      const code = typeof value === "string" ? value.trim().toUpperCase() : null;
      if (code === null || code.length > max || !/^[A-Z0-9]*$/.test(code)) {
        return reject("validation_failed");
      }
      return withCategories(replace({ shortCode: code }), code);
    }
    if (field === "priority") {
      const parsed = PrioritySchema.safeParse(value);
      if (!parsed.success) return reject("validation_failed");
      return withCategories(renumberWants(replace({ priority: parsed.data })), parsed.data);
    }
    if (field === "kind") {
      const parsed = CategoryKindSchema.safeParse(value);
      if (!parsed.success) return reject("validation_failed");
      return withCategories(replace({ kind: parsed.data }), parsed.data);
    }
    // bankAccountId: an existing account, or null for "Choose an account".
    if (value !== null && !record.accounts.some((a) => a.id === value)) {
      return reject("validation_failed");
    }
    const accountId = value === null ? UNASSIGNED_ACCOUNT_ID : (value as string);
    return withCategories(replace({ bankAccountId: accountId }), accountId);
  }

  if (running) return lockedNextCycle();
  const withEdit = (
    categories: Category[],
    change: Record<string, string | number>,
    stored: string | number,
    requested: string | number = stored,
  ): CategoryWriteOutcome => ({
    status: "applied",
    edit: { kind: "categories_changed", categories, change },
    categories,
    stored,
    capped: false,
    requested,
  });

  if (req.action === "add") {
    const id = ctx.newId();
    const added: Category = {
      id,
      name: ctx.newName,
      shortCode: "",
      priority: "want",
      kind: "variable",
      countsTowardSurplus: false,
      bankAccountId: UNASSIGNED_ACCOUNT_ID,
      cycleLimitVnd: 0,
      wantOrder: null,
    };
    return withEdit(renumberWants([...current, added]), { action: "add", entityId: id }, id);
  }

  if (req.action === "delete") {
    const target = current.find((c) => c.id === req.entityId);
    if (!target) return { status: "not_found" };
    const used =
      record.transactions.some((t) => t.categoryId === target.id) ||
      record.plannedItems.some((i) => i.categoryId === target.id);
    if (used) return { status: "error", code: "budget.category_in_use" };
    return withEdit(
      renumberWants(current.filter((c) => c !== target)),
      { action: "delete", entityId: target.id, cycleLimitVnd: target.cycleLimitVnd },
      target.id,
    );
  }

  // spreadRemaining: what is left of the total, split evenly, rounded down, remainder last.
  if (current.length === 0) return { status: "error", code: "budget.no_categories" };
  const left = Math.max(0, plan.totalVnd - sum(current.map((c) => c.cycleLimitVnd)));
  const shares = buildWeekLimits({
    totalVnd: left,
    weeks: current.length,
    roundingVnd: ctx.roundingVnd,
    weekSplit: "even",
  });
  const categories = current.map((c, i) => ({ ...c, cycleLimitVnd: c.cycleLimitVnd + shares[i]! }));
  return withEdit(categories, { action: "spreadRemaining", spreadVnd: left }, left);
}
