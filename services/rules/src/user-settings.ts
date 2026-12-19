/**
 * The business settings `rules` applies, read from identity `GET /settings` per user. A failed
 * read throws, so the event stays queued and is redelivered; defaults are never used in place of
 * a value the user may have changed. A missing or invalid value falls back to the registry default.
 */
import { SETTINGS, type SettingKey } from "@my-wife/contracts";
import { fetchWithPolicy, type FetchPolicy } from "@my-wife/service-kit";
import type { ContractSettings } from "./contract";
import type { PenaltySettings } from "./penalty";
import type { RewardSettings } from "./reward";
import type { TrialSettings } from "./trial";
import type { Weekday } from "./rule-change";
import type { WeeklyPenaltySettings } from "./weekly-penalty";

export type UserSettingsReaders = {
  readWeekCalendar: (userId: string) => Promise<{ timeZone: string; weekStartDay: Weekday }>;
  readPenaltySettings: (userId: string) => Promise<PenaltySettings>;
  readWeeklyPenaltySettings: (userId: string, at: Date) => Promise<WeeklyPenaltySettings>;
  readRewardSettings: (userId: string, at: Date) => Promise<RewardSettings>;
  readTrialSettings: (userId: string) => Promise<TrialSettings>;
  readCycleSettings: (userId: string) => Promise<{ cycleWeeks: number; timeZone: string }>;
  /** The values a commitment contract records, from one read so they belong together. */
  readContractSettings: (userId: string) => Promise<ContractSettings>;
};

export function createUserSettingsReaders(opts: {
  identityUrl: () => string;
  fetchFn?: FetchPolicy["fetchFn"];
}): UserSettingsReaders {
  async function values(userId: string): Promise<Record<string, unknown>> {
    const res = await fetchWithPolicy(
      `${opts.identityUrl()}/settings`,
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
  const calendar = async (userId: string) => {
    const all = await values(userId);
    return {
      timeZone: pick(all, "calendar.time_zone"),
      weekStartDay: pick(all, "calendar.week_start_day"),
    };
  };
  return {
    readWeekCalendar: calendar,
    readPenaltySettings: async (userId) => {
      const all = await values(userId);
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
    readContractSettings: async (userId) => {
      const all = await values(userId);
      return {
        thresholds: pick(all, "fault.thresholds"),
        weeklyCapVnd: pick(all, "penalty.weekly_cap_vnd"),
        unlock: pick(all, "contract.penalty_savings_unlock"),
      };
    },
    readRewardSettings: async (userId) => {
      const all = await values(userId);
      return {
        cleanStreakDays: pick(all, "reward.clean_streak_days"),
        unlockAmountVnd: pick(all, "reward.unlock_amount_vnd"),
        categoryId: null,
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
