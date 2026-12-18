import { z } from "zod";
import { IdSchema, IsoDateTimeSchema, okOrError } from "../common";
import { ReceiptParsedPayloadSchema } from "./events";
import { ReceiptStateSchema, TemplateStateSchema } from "./enums";

/** Cloudflare Email Worker -> ingest webhook. Authenticated with a shared secret header. */
export const InboundEmailWebhookRequestSchema = z.object({
  toAddress: z.string().min(1),
  rawBase64: z.string().min(1),
  sizeBytes: z.number().int().positive(),
});
export const InboundEmailWebhookResponseSchema = okOrError(
  z.object({ receiptId: IdSchema, state: ReceiptStateSchema }),
);

export const DeclareSenderRequestSchema = z.object({
  senderKey: z.string().min(1),
  bankAccountId: IdSchema,
});

export const BankSenderMapEntrySchema = z.object({
  senderKey: z.string().min(1),
  senderAddress: z.string().min(1),
  dkimDomain: z.string().min(1),
});
export const BankSenderMapResponseSchema = okOrError(
  z.object({ entries: z.array(BankSenderMapEntrySchema) }),
);

export const ConfirmTemplateRequestSchema = z.object({
  receiptId: IdSchema,
  accept: z.boolean(),
});
/** `GET /receipts/:id`: one receipt of the user with its normalized facts (ADR 0106). */
export const ReceiptViewResponseSchema = okOrError(
  z.object({ state: ReceiptStateSchema, receipt: ReceiptParsedPayloadSchema }),
);
export type ReceiptViewResponse = z.infer<typeof ReceiptViewResponseSchema>;

/** `POST /receipts/:id/confirm-template`: `parsed` when confirmed, `rejected` when not. */
export const ConfirmTemplateResponseSchema = okOrError(
  z.object({ state: z.enum(["parsed", "rejected"]) }),
);
export type ConfirmTemplateResponse = z.infer<typeof ConfirmTemplateResponseSchema>;

export const ReceiptTemplateViewSchema = z.object({
  id: IdSchema,
  sender: z.string(),
  state: TemplateStateSchema,
  version: z.number().int().positive(),
  matchCount: z.number().int().nonnegative(),
});

export const ForwardingAddressResponseSchema = okOrError(
  z.object({
    address: z.string().min(1),
    pendingConfirmationCode: z.string().nullable(),
    confirmationExpiresAt: IsoDateTimeSchema.nullable(),
  }),
);

/** `GET /forwarding/pending`: the Gmail confirmation waiting for the user; all null when none. */
export const ForwardingPendingResponseSchema = okOrError(
  z.object({
    pendingConfirmationCode: z.string().nullable(),
    confirmationLink: z.string().url().nullable(),
    confirmationExpiresAt: IsoDateTimeSchema.nullable(),
  }),
);

export const BankMailTestStateSchema = z.enum(["never_tested", "waiting", "read", "failed"]);
/** Why a check failed; the texts live in the locale files. */
export const BankMailTestHintSchema = z.enum(["check_forwarding_filter", "check_sender"]);

/** Longest text kept from the memo of a test mail (ADR 0088). */
export const BANK_MAIL_TEST_MEMO_MAX = 200;

/** `PUT /bank-mail-settings/:accountId` (ADR 0079). The account supplies the bank and the hint. */
export const SaveBankMailSettingRequestSchema = z.object({
  /** Must be an address of the admin sender map. */
  senderAddress: z.string().trim().min(1).max(254),
  expectMail: z.boolean().default(true),
});

export const BankMailSettingSchema = z.object({
  bankAccountId: IdSchema,
  bankBin: z.string().regex(/^\d{6}$/),
  senderKey: z.string().min(1),
  senderAddress: z.string().min(1),
  /** The last four digits of the account number, never more. */
  bankAccountHint: z.string().regex(/^\d{4}$/),
  expectMail: z.boolean(),
  testState: BankMailTestStateSchema,
  testStartedAt: IsoDateTimeSchema.optional(),
  testHint: BankMailTestHintSchema.optional(),
  /** Set only while `testState` is `read`: the test mail carried a valid bank signature (ADR 0081). */
  dkimVerified: z.literal(true).optional(),
  /** When the test receipt was read (ADR 0081). */
  testReadAt: IsoDateTimeSchema.optional(),
  /**
   * The memo of the test mail, set only while `testState` is `read` (ADR 0088). Untrusted email
   * text: show it as plain text, never act on it, never log it.
   */
  testReadMemo: z.string().min(1).max(BANK_MAIL_TEST_MEMO_MAX).optional(),
});

/** Answer of the save route and of `POST /bank-mail-settings/:accountId/test` (no body). */
export const BankMailSettingResponseSchema = okOrError(BankMailSettingSchema);
/** `GET /bank-mail-settings`. */
export const BankMailSettingListResponseSchema = okOrError(
  z.object({ settings: z.array(BankMailSettingSchema) }),
);
export type BankMailTestState = z.infer<typeof BankMailTestStateSchema>;
export type BankMailTestHint = z.infer<typeof BankMailTestHintSchema>;
export type BankMailSetting = z.infer<typeof BankMailSettingSchema>;
