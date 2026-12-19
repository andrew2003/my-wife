import { SETTINGS } from "@my-wife/contracts";
import type { ActionItemSettings } from "./action-item-service";

export interface ActionItemDigestRunnerDeps {
  /** Time is a parameter so the digest times can be simulated. */
  now: () => Date;
  /** Users that have action items. */
  userIds: () => Promise<string[]>;
  settings: { get(userId: string): Promise<ActionItemSettings> };
  /** The digest rule of the action item service. */
  /** `slot` names the digest (local date and morning or evening); a retry repeats it. */
  runDigest: (userId: string, slot: string) => Promise<unknown>;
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
 * on the next run of the same local day. Run `run` from a timer.
 */
export function createActionItemDigestRunner(deps: ActionItemDigestRunnerDeps) {
  /** Local date of the last run, per user and digest. */
  const runs = new Map<string, string>();
  return {
    async run(): Promise<void> {
      for (const userId of await deps.userIds()) {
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
          if (due.length === 0) continue;
          await deps.runDigest(userId, `${date}-${due.at(-1)![0]}`);
          for (const [digest] of due) runs.set(`${userId}:${digest}`, date);
        } catch (err) {
          // One user's failure must not stop the others. The slot stays unmarked, so the next
          // run tries it again. Only the error name is logged: a chat error may carry a token.
          const reason = err instanceof Error ? err.name : "unknown";
          deps.log?.error({ userId, reason }, "action item digest failed");
        }
      }
    },
  };
}
