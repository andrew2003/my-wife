/** The real dependencies of the inbound pipeline, shared by main.ts and the dev runner. */
import { SETTINGS } from "@my-wife/contracts";
import type { IngestDeps } from "./app";
import type { BankMailStore } from "./bank-mail";
import { createBudgetClient, type BudgetFetch } from "./budget-client";
import { createMailauthVerifier, type DkimVerifier } from "./dkim";
import type { ForwardingStore } from "./forwarding";
import type { ForwardingAddressStore } from "./forwarding-address";
import { createIdentityClient, type IdentityFetch } from "./identity-client";
import { MemoryTemplateStore, type TemplateStore } from "./learning";
import type { RetentionDeps } from "./retention";
import type { IngestStore } from "./store";

export type RuntimeOptions = {
  identityUrl: string | (() => string);
  fetch?: IdentityFetch;
  budgetUrl: string | (() => string);
  budgetFetch?: BudgetFetch;
  bankMail: BankMailStore;
  addresses: ForwardingAddressStore;
  forwarding: ForwardingStore;
  store: IngestStore;
  /** Learned layouts; kept only in this process when absent (dev runner). */
  templates?: TemplateStore;
  publish: IngestDeps["publish"];
  /** Webhook secret; empty turns the webhook off. */
  secret: string;
  /** False without a master key to seal mail with. */
  canStoreMail?: boolean;
  /** `in.<domain>`; null leaves users without an address. */
  mailDomain: string | null;
  verifyDkim?: DkimVerifier;
  now?: () => Date;
};

/** The cleanup job's dependencies; the caller schedules it (`startMailRetention`). */
export function createRetentionDeps(
  options: Pick<RuntimeOptions, "identityUrl" | "fetch" | "store">,
): RetentionDeps {
  const identity = createIdentityClient(options);
  return { store: options.store, userRetentionDays: (id) => identity.mailRetentionDays(id) };
}

export function createRuntimeDeps(options: RuntimeOptions): IngestDeps {
  const identity = createIdentityClient(options);
  const { addresses } = options;
  return {
    secret: options.secret,
    canStoreMail: options.canStoreMail,
    store: options.store,
    publish: options.publish,
    forwarding: options.forwarding,
    addresses,
    bankMail: options.bankMail,
    accounts: createBudgetClient({ budgetUrl: options.budgetUrl, fetch: options.budgetFetch }),
    testReadTimeout: (userId) => identity.testReadTimeoutMinutes(userId),
    userLearningSettings: (userId) => identity.learningSettings(userId),
    learning: { templates: options.templates ?? new MemoryTemplateStore() },
    mailDomain: options.mailDomain,
    verifyDkim: options.verifyDkim ?? createMailauthVerifier(),
    now: options.now ?? (() => new Date()),
    users: {
      resolve: async (token) => {
        const userId = await addresses.findUserByToken(token.toLowerCase());
        if (!userId) return null;
        const emailConsent = await identity.emailConsent(userId);
        // Nothing more is read for a user whose mail is going to be refused.
        const holdMatchWindowHours = emailConsent
          ? await identity.holdMatchWindowHours(userId)
          : undefined;
        return { userId, emailConsent, holdMatchWindowHours };
      },
    },
    senderMap: (userId) => identity.senderMap(userId),
    // No layout is registered in code; an unknown one waits for the user.
    templates: [],
    settings: {
      maxEmailBytes: SETTINGS["ingest.max_email_bytes"].default,
      holdMatchWindowHours: SETTINGS["ingest.hold_match_window_hours"].default,
      forwardConfirmationTtlHours: SETTINGS["ingest.forward_confirmation_ttl_hours"].default,
    },
  };
}
