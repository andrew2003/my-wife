/**
 * The `channel_unhealthy` items (spec 31 section 4) of the API key and of bank mail, read from
 * the routes of `ai` and `ingest` (ADR 0146). Calendar links are reported by `sync`, the chat bot
 * by notify's own deliveries.
 */
import {
  BankMailSettingListResponseSchema,
  DegradedStatusSchema,
  ListKeysResponseSchema,
  type ActionItemReport,
} from "@my-wife/contracts";

/** `GET` of a route of the owning service for the user, already checked for success. */
export type OwnerRead = (path: string) => Promise<unknown>;

/** Reasons of a degraded model that only the user can end; an outage or the token cap are not. */
const KEY_REASONS: ReadonlySet<string> = new Set(["key_invalid", "no_credit"]);

/** The complete current set of owner `ai`; throws when it cannot be told. */
export async function readLlmKeyItems(read: OwnerRead): Promise<ActionItemReport[]> {
  const keys = ListKeysResponseSchema.parse(await read("/keys"));
  if (!keys.ok) throw new Error(keys.error.code);
  const status = (await read("/status/degraded")) as { data?: unknown } | null;
  const { reason } = DegradedStatusSchema.parse(status?.data);
  const invalid = keys.data.keys.some((key) => key.role === "primary" && !key.valid);
  if (!invalid && !(reason && KEY_REASONS.has(reason))) return [];
  return [
    {
      kind: "channel_unhealthy",
      ownerService: "ai",
      ref: "llm_key",
      title: { key: "ai.action.llm_key_failed", params: {} },
      dueAt: null,
      link: "/settings?section=model",
    },
  ];
}

/** The complete current set of owner `ingest`; throws when it cannot be told. */
export async function readBankMailItems(read: OwnerRead): Promise<ActionItemReport[]> {
  const body = BankMailSettingListResponseSchema.parse(await read("/bank-mail-settings"));
  if (!body.ok) throw new Error(body.error.code);
  return body.data.settings
    .filter((s) => s.expectMail && s.testState === "failed")
    .map((s): ActionItemReport => ({
      kind: "channel_unhealthy",
      ownerService: "ingest",
      ref: `bank_mail:${s.bankAccountId}`,
      title: { key: "ingest.action.bank_mail_failed", params: { hint: s.bankAccountHint } },
      dueAt: null,
      link: "/budget/sheet?tab=accounts",
    }));
}
