/** When the user sent a chat message, by the clock of the platform. */

/** A platform delivers an update again for a day at most, so an older time is not believed. */
const MAX_DELIVERY_DELAY_MS = 24 * 60 * 60 * 1000;

/** Discord snowflakes count milliseconds from 2015-01-01 above 22 bits of other data. */
const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const SNOWFLAKE_PATTERN = /^\d{1,20}$/;

/**
 * The channel time as an ISO string, never later than `receivedAt`. A missing or implausible one
 * gives `receivedAt`, the latest instant the message can have been sent.
 */
function channelSentAt(channelMs: number, receivedAt: Date): string {
  const delay = receivedAt.getTime() - channelMs;
  const believable = delay >= 0 && delay <= MAX_DELIVERY_DELAY_MS;
  return believable ? new Date(channelMs).toISOString() : receivedAt.toISOString();
}

/** `message.date` of a Telegram update is in whole Unix seconds. */
export function telegramSentAt(date: unknown, receivedAt: Date): string {
  return channelSentAt(typeof date === "number" ? date * 1000 : Number.NaN, receivedAt);
}

/** A Discord interaction carries its creation time in its id. */
export function discordSentAt(id: unknown, receivedAt: Date): string {
  const made =
    typeof id === "string" && SNOWFLAKE_PATTERN.test(id)
      ? Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS)
      : Number.NaN;
  return channelSentAt(made, receivedAt);
}
