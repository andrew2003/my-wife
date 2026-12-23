/**
 * The business settings `rules` applies, read from identity `GET /settings` per user. A failed
 * read throws, so the event stays queued and is redelivered; defaults are never used in place of
 * a value the user may have changed. A missing or invalid value falls back to the registry default.
 */
import {
  RuleTermsSchema,
  SETTINGS,
  type RuleTerms,
  type RuleTermsCycle,
  type SettingKey,
} from "@my-wife/contracts";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { ContractSettings } from "./contract";
import type { EvidenceSettings } from "./evidence";
import type { PenaltySettings } from "./penalty";
import type { RewardSettings } from "./reward";
import type { TrialSettings } from "./trial";
import type { PastZone, WeekCalendar, WeekZone } from "./user-week";
import type { WeeklyPenaltySettings } from "./weekly-penalty";

export type UserSettingsReaders = {
  readWeekCalendar: (userId: string) => Promise<WeekCalendar>;
  readPenaltySettings: (userId: string, cycleId?: string) => Promise<PenaltySettings>;
  readWeeklyPenaltySettings: (userId: string, at: Date) => Promise<WeeklyPenaltySettings>;
  readRewardSettings: (userId: string, at: Date, cycleId?: string) => Promise<RewardSettings>;
  readTrialSettings: (userId: string) => Promise<TrialSettings>;
  /** File size limit and retention of evidence; platform-wide values set by the admin. */
  readEvidenceSettings: (userId: string) => Promise<EvidenceSettings>;
  readCycleSettings: (userId: string) => Promise<{ cycleWeeks: number; timeZone: string }>;
  /** The values a commitment contract records, from one read so they belong together. */
  readContractSettings: (userId: string, cycleId?: string) => Promise<ContractSettings>;
  /** Asks identity to put the values written for this signed cycle in force (ADR 0127). */
  applyPendingTerms: (userId: string, cycleId: string) => Promise<void>;
  /** The rule terms of a cycle (ADR 0127); null when there is no next draft. */
  readRuleTerms: (userId: string, cycle: RuleTermsCycle) => Promise<RuleTerms | null>;
};

export function createUserSettingsReaders(opts: {
  identityUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
}): UserSettingsReaders {
  /** With a cycle id: the settings the signature of that cycle stores. */
  async function values(userId: string, cycleId?: string): Promise<Record<string, unknown>> {
    const path = cycleId
      ? `/internal/rule-terms/settings?cycleId=${encodeURIComponent(cycleId)}`
      : "/settings";
    const res = await fetchWithPolicy(
      `${opts.identityUrl()}${path}`,
      { headers: { "x-user-id": userId } },
      { idempotent: true, fetchFn: opts.fetchFn },
    );
    const body = (res.ok ? await res.json() : null) as {
      ok?: boolean;
      data?: { values?: Record<string, unknown> };
    } | null;
    const found = body?.ok ? body.data?.values : undefined;
    if (!found) throw new Error(`identity settings unavailable (${res.status})`);
    return found;
  }
  const pick = <K extends SettingKey>(
    all: Record<string, unknown>,
    key: K,
  ): (typeof SETTINGS)[K]["default"] => {
    const parsed = SETTINGS[key].schema.safeParse(all[key]);
    return (parsed.success ? parsed.data : SETTINGS[key].default) as never;
  };
  /** The old zone of one switch-over record and the last week close that belongs to it. */
  function pastZone(value: unknown): PastZone | undefined {
    const { fromZone, switchesAt } = (value ?? {}) as Record<string, unknown>;
    const zone = SETTINGS["calendar.time_zone"].schema.safeParse(fromZone);
    return zone.success && typeof switchesAt === "string" && !Number.isNaN(Date.parse(switchesAt))
      ? { timeZone: zone.data, until: switchesAt }
      : undefined;
  }
  /** The zone switch-overs; a failed read throws like any other settings read. */
  async function pastZones(
    userId: string,
  ): Promise<Pick<WeekZone, "previousZone" | "earlierZones">> {
    const res = await fetchWithPolicy(
      `${opts.identityUrl()}/settings/time-zone-switch`,
      { headers: { "x-user-id": userId } },
      { idempotent: true, fetchFn: opts.fetchFn },
    );
    const body = (res.ok ? await res.json() : null) as {
      ok?: boolean;
      data?: { switch?: { earlier?: unknown } | null };
    } | null;
    if (!body?.ok) throw new Error(`identity time zone switch unavailable (${res.status})`);
    const latest = pastZone(body.data?.switch);
    if (!latest) return {};
    const { earlier } = body.data?.switch ?? {};
    const older = (Array.isArray(earlier) ? earlier : []).flatMap((e) => pastZone(e) ?? []);
    return { previousZone: latest, ...(older.length > 0 ? { earlierZones: older } : {}) };
  }
  const calendar = async (userId: string) => {
    const all = await values(userId);
    const past = await pastZones(userId);
    return {
      timeZone: pick(all, "calendar.time_zone"),
      weekStartDay: pick(all, "calendar.week_start_day"),
      ...past,
    };
  };
  return {
    readWeekCalendar: calendar,
    readEvidenceSettings: async (userId) => {
      const all = await values(userId);
      return {
        maxFileMb: pick(all, "evidence.max_file_mb"),
        retentionDays: pick(all, "evidence.retention_days"),
      };
    },
    readPenaltySettings: async (userId, cycleId) => {
      const all = await values(userId, cycleId);
      return {
        needMode: pick(all, "penalty.need_overspend_mode"),
        overspendPercent: pick(all, "penalty.overspend_percent"),
        wantDeductionOrder: pick(all, "penalty.want_deduction_order"),
        withdrawalExtraPercent: pick(all, "penalty.withdrawal_extra_percent"),
        paymentGraceDays: pick(all, "penalty.payment_grace_days"),
      };
    },
    readWeeklyPenaltySettings: async (userId) => {
      const all = await values(userId);
      return {
        thresholds: pick(all, "fault.thresholds"),
        weeklyCapVnd: pick(all, "penalty.weekly_cap_vnd"),
      };
    },
    readRuleTerms: async (userId, cycle) => {
      const res = await fetchWithPolicy(
        `${opts.identityUrl()}/settings/rule-terms?cycle=${cycle}`,
        { headers: { "x-user-id": userId } },
        { idempotent: true, fetchFn: opts.fetchFn },
      );
      const body = (await res.json().catch(() => null)) as {
        data?: { terms?: unknown };
        error?: { code?: string };
      } | null;
      if (res.status === 404 && body?.error?.code === "identity.no_next_draft") return null;
      const terms = RuleTermsSchema.safeParse(res.ok ? body?.data?.terms : undefined);
      if (!terms.success) throw new Error(`identity rule terms unavailable (${res.status})`);
      return terms.data;
    },
    applyPendingTerms: async (userId, cycleId) => {
      const res = await fetchWithPolicy(
        `${opts.identityUrl()}/internal/rule-terms/apply`,
        {
          method: "POST",
          headers: { "x-user-id": userId, "content-type": "application/json" },
          body: JSON.stringify({ cycleId }),
        },
        { idempotent: true, fetchFn: opts.fetchFn },
      );
      if (!res.ok) throw new Error(`pending terms not applied (${res.status})`);
    },
    readContractSettings: async (userId, cycleId) => {
      const all = await values(userId, cycleId);
      return {
        thresholds: pick(all, "fault.thresholds"),
        weeklyCapVnd: pick(all, "penalty.weekly_cap_vnd"),
        unlock: pick(all, "contract.penalty_savings_unlock"),
      };
    },
    readRewardSettings: async (userId, _at, cycleId) => {
      const all = await values(userId, cycleId);
      return {
        cleanStreakDays: pick(all, "reward.clean_streak_days"),
        unlockAmountVnd: pick(all, "reward.unlock_amount_vnd"),
        categoryId: null,
        cleanWeekClearsPoints: pick(all, "fault.clean_week_clears_points"),
      };
    },
    readCycleSettings: async (userId) => {
      const all = await values(userId);
      return {
        cycleWeeks: pick(all, "budget.cycle_weeks"),
        timeZone: pick(all, "calendar.time_zone"),
      };
    },
    readTrialSettings: async (userId) => {
      const all = await values(userId);
      return {
        weeks: pick(all, "trial.weeks"),
        installmentsK: pick(all, "trial.installments_k"),
        timeZone: pick(all, "calendar.time_zone"),
        weekStartDay: pick(all, "calendar.week_start_day"),
      };
    },
  };
}
