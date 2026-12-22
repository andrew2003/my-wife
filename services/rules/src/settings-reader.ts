/** Reads the user's fault settings from identity `GET /settings`. */
import { SETTINGS, type SettingKey } from "@my-wife/contracts";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { FaultSettings } from "./fault";

/** An unknown zone would make every later review of the fault throw. */
function knownZone(zone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return SETTINGS["calendar.time_zone"].default;
  }
}

/**
 * A failed read throws: scoring a user with the defaults would be wrong, so the event is left
 * for redelivery. A missing or invalid value falls back to the registry default.
 */
export function createFaultSettingsReader(opts: {
  identityUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
}): (userId: string) => Promise<FaultSettings> {
  return async (userId) => {
    const res = await fetchWithPolicy(
      `${opts.identityUrl()}/settings`,
      { headers: { "x-user-id": userId } },
      { idempotent: true, fetchFn: opts.fetchFn },
    );
    const body = (res.ok ? await res.json() : null) as {
      ok?: boolean;
      data?: { values?: Record<string, unknown> };
    } | null;
    const values = body?.ok ? body.data?.values : undefined;
    if (!values) throw new Error(`identity settings unavailable (${res.status})`);
    const read = <K extends SettingKey>(key: K): (typeof SETTINGS)[K]["default"] => {
      const parsed = SETTINGS[key].schema.safeParse(values[key]);
      return (parsed.success ? parsed.data : SETTINGS[key].default) as never;
    };
    // The routine's own grace wins over the global key (spec 22 section 1).
    const own = values["routine.commit.wake"] as { grace_minutes?: unknown } | undefined;
    const wakeGrace = [own?.grace_minutes, values["routine.wake_grace_minutes"]].find(
      (v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0,
    );
    // Only the values identity holds; the review falls back to the registry defaults.
    const seconds = (key: SettingKey, unit: number) => {
      const parsed = SETTINGS[key].schema.safeParse(values[key]);
      return parsed.success ? (parsed.data as number) * unit : undefined;
    };
    const signals = Object.entries({
      late_start: seconds("monitor.late_start_grace_minutes", 60),
      no_face: seconds("monitor.no_face_seconds", 1),
      camera_off: seconds("monitor.heartbeat_missing_seconds", 1),
      heartbeat_lost: seconds("monitor.heartbeat_missing_seconds", 1),
      tab_away: seconds("monitor.tab_away_seconds", 1),
    }).filter(([, v]) => v !== undefined);
    return {
      ...(signals.length > 0 ? { signalSeconds: Object.fromEntries(signals) } : {}),
      timeZone: knownZone(read("calendar.time_zone")),
      ...(wakeGrace !== undefined ? { wakeGraceMinutes: wakeGrace } : {}),
      weights: {
        camera_off: read("fault.weight.camera_off"),
        heartbeat_lost: read("fault.weight.camera_off"),
        no_face: read("fault.weight.no_face"),
        tab_away: read("fault.weight.tab_away"),
        wake_late: read("fault.weight.wake_late"),
        bedtime_missed: read("fault.weight.bedtime_missed"),
        late_start: read("fault.weight.late_start"),
        routine_missed: read("fault.weight.routine_missed"),
      },
      honestPercent: read("fault.reason_multiplier_percent.honest"),
      silentPercent: read("fault.reason_multiplier_percent.silent"),
      quotaPerWeek: read("reason.quota_per_week"),
      minAnswerHours: read("fault.min_answer_hours"),
      urgentSilentAfterSeconds: read("monitor.urgent_silent_fault_after_seconds"),
      incidentWaiver: read("admin.incident_waiver_default"),
    };
  };
}
