import {
  CurrentWeekResponseSchema,
  WeeklyReviewResponseSchema,
  type WeeklyReview,
} from "@my-wife/contracts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// The shape of the review is the contract's: `WeeklyReviewResponseSchema` (ADR 0048). The screen
// only displays what the schedule service computed.
export type Review = WeeklyReview;
export type ReviewSuggestion = Review["suggestions"][number];

export type ReviewResult =
  | { status: "ready"; review: Review }
  | { status: "not_ready" }
  | { status: "empty" }
  | { status: "error" };

export type AcceptResult = { ok: true } | { ok: false; errorKey: string };

/** Reads the review of a week (the current week when no id is given). */
export async function loadReview(
  weekId: string | undefined,
  doFetch: FetchLike = fetch,
): Promise<ReviewResult> {
  try {
    let id = weekId;
    if (!id) {
      const res = await doFetch("/api/weeks/current", { cache: "no-store" });
      if (res.status === 404) return { status: "empty" };
      if (!res.ok) return { status: "error" };
      const week = CurrentWeekResponseSchema.safeParse(await res.json());
      if (!week.success || !week.data.ok) return { status: "error" };
      id = week.data.data.week.id;
    }
    const res = await doFetch(`/api/weeks/${encodeURIComponent(id)}/review`, {
      cache: "no-store",
    });
    if (res.status === 409) return { status: "not_ready" };
    if (res.status === 404) return { status: "empty" };
    if (!res.ok) return { status: "error" };
    const parsed = WeeklyReviewResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok
      ? { status: "ready", review: parsed.data.data.review }
      : { status: "error" };
  } catch {
    return { status: "error" };
  }
}

/** Accepts a suggestion: the service applies the suggested durations to the listed tasks. */
export async function acceptSuggestion(
  weekId: string,
  suggestion: ReviewSuggestion,
  doFetch: FetchLike = fetch,
): Promise<AcceptResult> {
  try {
    const res = await doFetch(`/api/weeks/${encodeURIComponent(weekId)}/review/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: suggestion.kind,
        tasks: suggestion.tasks.map((t) => ({ taskId: t.taskId, minutes: t.suggestedMinutes })),
      }),
    });
    return res.ok ? { ok: true } : { ok: false, errorKey: "review.error.accept" };
  } catch {
    return { ok: false, errorKey: "review.error.accept" };
  }
}
