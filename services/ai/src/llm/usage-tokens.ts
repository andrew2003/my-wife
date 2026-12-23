/** Only the usage fields of a provider's answer; every step may be missing. */
type UsageReply = {
  usage?: { total_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown };
  usageMetadata?: { totalTokenCount?: unknown };
} | null;

const count = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);

/** Tokens a provider says the call used, in any of the supported reply shapes. */
export function usageTokens(reply: unknown): number | undefined {
  const r = reply as UsageReply;
  const total =
    count(r?.usage?.total_tokens) ||
    count(r?.usageMetadata?.totalTokenCount) ||
    count(r?.usage?.input_tokens) + count(r?.usage?.output_tokens);
  return total > 0 ? total : undefined;
}
