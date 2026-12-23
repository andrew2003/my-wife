import { SETTINGS } from "@my-wife/contracts";
import { DEFAULT_RETRY_BACKOFF_SECONDS } from "../dispatch/dispatcher";
import type { ActionItemSettings } from "./action-item-service";
import { errorDetails } from "./error-details";

export interface ActionItemDigestRunnerDeps {
  /** Time is a parameter so the digest times can be simulated. */
  now: () => Date;
  /** Users that have action items. */
  userIds: () => Promise<string[]>;
  settings: { get(userId: string): Promise<ActionItemSettings> };
  /** The digest rule of the action item service. */
  /** `slot` names the digest (local date and morning or evening); a retry repeats it. */
  runDigest: (userId: string, slot: string) => Promise<unknown>;
  /** A digest was given up after its last try, which failed with `err`. */
  onGiveUp?: (userId: string, err: unknown) => Promise<void>;
  log?: { error: (details: object, message: string) => void };
}

const minutesOfDay = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

function localParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/**
 * Runs the action item digest once per user and local day for each of
 * `notify.morning_digest_time` and `notify.evening_digest_time`, once that time has been reached.
 * When several are due at once (late start) only one digest is sent. A repeat after a restart is
 * harmless: items already messaged are skipped by the digest rule. A failed digest is tried again
 * with a growing wait, at most `notify.delivery_retries` times and only on the same local day; then
 * it is given up and its items stay for the next digest. Run `run` from a timer.
 */
export function createActionItemDigestRunner(deps: ActionItemDigestRunnerDeps) {
  /** Local date of the last run, per user and digest. */
  const runs = new Map<string, string>();
  /** The digest waiting for a retry, per user. */
  const failures = new Map<string, { slot: string; attempts: number; nextAt: number }>();
  return {
    async run(): Promise<void> {
      // Users side by side: a slow one must not delay the others.
      const runUser = async (userId: string) => {
        let tried: { slot: string; kinds: string[]; date: string; retries: number } | undefined;
        const markDone = (kinds: string[], date: string) => {
          for (const kind of kinds) runs.set(`${userId}:${kind}`, date);
          failures.delete(userId);
        };
        try {
          const settings = await deps.settings.get(userId);
          const timeZone = settings.timeZone ?? SETTINGS["calendar.time_zone"].default;
          const { date, minutes } = localParts(deps.now(), timeZone);
          const times: [string, string][] = [
            [
              "morning",
              settings.morningDigestTime ?? SETTINGS["notify.morning_digest_time"].default,
            ],
            [
              "evening",
              settings.eveningDigestTime ?? SETTINGS["notify.evening_digest_time"].default,
            ],
          ];
          const due = times.filter(
            ([digest, time]) =>
              minutes >= minutesOfDay(time) && runs.get(`${userId}:${digest}`) !== date,
          );
          if (due.length === 0) return;
          const slot = `${date}-${due.at(-1)![0]}`;
          const failed = failures.get(userId);
          if (failed?.slot === slot && deps.now().getTime() < failed.nextAt) return;
          const kinds = due.map(([kind]) => kind);
          const retries = settings.deliveryRetries ?? SETTINGS["notify.delivery_retries"].default;
          tried = { slot, kinds, date, retries };
          await deps.runDigest(userId, slot);
          markDone(kinds, date);
        } catch (err) {
          // One user's failure must not stop the others.
          const details = { userId, ...errorDetails(err) };
          // Without the settings nothing was tried; the next run reads them again.
          if (!tried) {
            deps.log?.error(details, "action item digest failed");
            return;
          }
          const { slot, kinds, date, retries } = tried;
          const failed = failures.get(userId);
          const attempt = (failed?.slot === slot ? failed.attempts : 0) + 1;
          const gaveUp = attempt > retries;
          if (gaveUp) {
            markDone(kinds, date);
            await deps.onGiveUp?.(userId, err);
          } else {
            const backoff = DEFAULT_RETRY_BACKOFF_SECONDS;
            const delay = backoff[Math.min(attempt, backoff.length) - 1]!;
            const nextAt = deps.now().getTime() + delay * 1000;
            failures.set(userId, { slot, attempts: attempt, nextAt });
          }
          deps.log?.error({ ...details, slot, attempt, gaveUp }, "action item digest failed");
        }
      };
      await Promise.all((await deps.userIds()).map(runUser));
    },
  };
}
