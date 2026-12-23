/**
 * The demo week reads as lived, but its focus block of today has no start on record, so monitor's
 * late-start check would open a fault soon after the reset (MW-670).
 */
import { SETTINGS } from "@my-wife/contracts";
import type { SessionStore } from "@my-wife/monitor";

const MINUTE_MS = 60_000;

/**
 * A block that begins within this long after the reset is covered too, so it cannot raise the
 * fault minutes into a demo. A block further away is judged as usual. A demo value, not a setting.
 */
const COVERED_AHEAD_MS = 60 * MINUTE_MS;

type DayReply = {
  data: {
    blocks: {
      id: string;
      monitored: boolean;
      occurrence: { startsAt: string; endsAt: string };
    }[];
  };
};

/**
 * Records in monitor's store a camera session, started on time and already over, for each
 * monitored block of today that is running or about to begin. It is not an active session, so the
 * schedule screens still show the block as current and a focus session can be started on it. The
 * timetable is read from `schedule`, so no block time is repeated here. A repeat changes nothing.
 */
export async function seedDemoFocusStarts(deps: {
  sessions: SessionStore;
  scheduleUrl: string;
  userId: string;
  now: Date;
}): Promise<void> {
  const { sessions, userId, now } = deps;
  // The demo user keeps the default zone, as the rest of the seed assumes.
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: SETTINGS["calendar.time_zone"].default as string,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const res = await fetch(`${deps.scheduleUrl}/timetable-rows/day/${date}`, {
    headers: { "x-user-id": userId },
  });
  if (!res.ok) throw new Error(`demo seed: timetable of ${date} ${res.status}`);
  for (const block of ((await res.json()) as DayReply).data.blocks) {
    const startsMs = Date.parse(block.occurrence.startsAt);
    if (!block.monitored || Date.parse(block.occurrence.endsAt) <= now.getTime()) continue;
    if (startsMs - now.getTime() > COVERED_AHEAD_MS) continue;
    const minutes = SETTINGS["schedule.pomodoro_work_minutes"].default as number;
    const startedAt = new Date(startsMs).toISOString();
    const endedAt = new Date(startsMs + minutes * MINUTE_MS).toISOString();
    const id = `demo-focus-${block.id}-${date}`;
    if (sessions.get(userId, id)) continue;
    sessions.add({
      id,
      userId,
      taskId: id,
      profile: "camera",
      deviceId: "demo-seed",
      startedAt,
      endedAt,
      lastHeartbeatAt: endedAt,
      firstSignalAt: startedAt,
    });
  }
}
