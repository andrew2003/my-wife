export { createApp, SERVICE_NAME, WEBHOOK_PATH, SECRET_HEADER, type IngestDeps } from "./app";
export { createMailauthVerifier, type DkimVerifier, type DnsResolver } from "./dkim";
export { createDkimResolver, type DkimEnvironment, type DkimResolverOptions } from "./dkim-trust";
export { fingerprintOfMail, type PipelineDeps, type SenderMapEntry } from "./pipeline";
export {
  GMAIL_FORWARDING_SENDERS,
  MemoryForwardingStore,
  type ForwardingSender,
  type ForwardingStore,
  type PendingConfirmation,
} from "./forwarding";
export { assertTransition, canTransition } from "./receipt-state";
export { MemoryIngestStore, type IngestStore, type ReceiptRecord } from "./store";
export {
  BASIC_BANK_TEMPLATE,
  FOREIGN_CARD_TEMPLATE,
  fingerprintTemplate,
  type RegisteredTemplate,
  type TemplateParser,
} from "./templates";
export {
  confirmTemplateRead,
  handleTemplateReadResult,
  MemoryTemplateStore,
  verifyLlmRead,
  type LearnedTemplate,
  type TemplateStore,
} from "./learning";
export {
  expireTests,
  MemoryBankMailStore,
  saveBankMailSetting,
  startTest,
  TEST_FAILED_HINTS,
  type BankMailInput,
  type BankMailSetting,
  type BankMailStore,
  type TestState,
} from "./bank-mail";
