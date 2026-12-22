/**
 * The I-am-up button of the wake message. It is a quick reply of the shared adapter, but not a
 * notify question: schedule owns the check-in and its deadline.
 */
import { fetchWithPolicy } from "@my-wife/service-kit";
import { IsoDateSchema, type Question } from "@my-wife/contracts";

const PREFIX = "wake.";

/** The button of one local day. Adapters encode it as `wake.<day>:up` (no `:` in the id). */
export function wakeButton(day: string, now: Date): Question {
  return {
    id: `${PREFIX}${day}`,
    sourceService: "schedule",
    kind: "routine_checkin",
    options: [{ value: "up", labelKey: "routine.wake_button" }],
    // Not tracked as a question, so nothing expires it; schedule decides what a late tap means.
    expiresAt: now.toISOString(),
    state: "created",
  };
}

/** The day of a tapped wake button; undefined for any other button. */
export function wakeButtonDay(questionId: string): string | undefined {
  if (!questionId.startsWith(PREFIX)) return undefined;
  const day = IsoDateSchema.safeParse(questionId.slice(PREFIX.length));
  return day.success ? day.data : undefined;
}

/** `POST /wake/up` of schedule. The base URL is read per tap. */
export function createDeployedWakeCheckin(urls: {
  scheduleUrl: () => string;
}): (userId: string, day: string, tappedAt: string) => Promise<void> {
  return async (userId, day, tappedAt) => {
    const res = await fetchWithPolicy(`${urls.scheduleUrl()}/wake/up`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": userId },
      body: JSON.stringify({ day, sentAt: tappedAt }),
    });
    if (!res.ok) throw new Error(`schedule refused the wake check-in: ${res.status}`);
  };
}
