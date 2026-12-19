import type { SettingKey } from "@my-wife/contracts";

/**
 * Settings of the signed rewards and penalties section that the contract does not store, so an
 * edit would reach the signed cycle (spec 12 section 6). Tiers and weekly cap are not here:
 * `rules` computes a signed cycle from the values in the contract.
 */
const SIGNED_SETTING_KEYS: ReadonlySet<SettingKey> = new Set<SettingKey>([
  "penalty.overspend_percent",
  "penalty.need_overspend_mode",
  "penalty.withdrawal_extra_percent",
  "penalty.want_deduction_order",
  "reward.clean_streak_days",
  "reward.unlock_amount_vnd",
]);

export function isSignedSettingKey(key: SettingKey): boolean {
  return SIGNED_SETTING_KEYS.has(key);
}

/** True while a signed contract locks the user's signed settings; rejects when unknown. */
export type SignedCycleLock = (userId: string) => Promise<boolean>;

/** Transport limit of the internal read, so saving a setting never hangs on a stuck service. */
const LOCK_TIMEOUT_MS = 3_000;

export function createSignedCycleLockReader(options: {
  /** Read per request, so the dev runner can pass the URL of a service that starts later. */
  rulesUrl: () => string;
  fetch?: typeof fetch;
}): SignedCycleLock {
  return async (userId) => {
    const res = await (options.fetch ?? fetch)(`${options.rulesUrl()}/internal/signed-cycle-lock`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(LOCK_TIMEOUT_MS),
    });
    const body = res.ok ? ((await res.json()) as { data?: { locked?: unknown } }) : undefined;
    const locked = body?.data?.locked;
    if (typeof locked !== "boolean") throw new Error(`signed cycle lock unknown (${res.status})`);
    return locked;
  };
}
