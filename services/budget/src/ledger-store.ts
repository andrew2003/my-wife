/**
 * The budget store over a repository that outlives the process (MW-399). Every operation loads
 * the user's record, applies the same rules as the in-memory store and saves the result, so the
 * ledger logic exists once.
 */
import {
  createStoreClaims,
  MemorySampleBudgetStore,
  type SampleBudgetRecord,
  type SampleBudgetStore,
} from "./onboarding";

type DeferredWeekCloses = Pick<
  SampleBudgetStore,
  "deferWeekClose" | "listDeferredWeekCloses" | "removeDeferredWeekClose"
>;

export interface LedgerRepository extends DeferredWeekCloses {
  /** A fresh copy of the stored record; changing it changes nothing. */
  read(userId: string): Promise<SampleBudgetRecord | undefined>;
  readAll(): Promise<SampleBudgetRecord[]>;
  /** Returns false, writing nothing, when the user already has a record. */
  insert(record: SampleBudgetRecord): Promise<boolean>;
  /**
   * Runs `change` on the user's record under an exclusive lock and saves what it changed, with
   * the audit entries it appended, in one transaction. A throw saves nothing.
   */
  update<T>(
    userId: string,
    change: (record: SampleBudgetRecord | undefined) => Promise<T>,
  ): Promise<T>;
}

/** Operations whose first argument is the user and that change the record. */
type Write =
  | "markAnnounced"
  | "setAccountCode"
  | "addAccount"
  | "updateAccount"
  | "deleteAccount"
  | "confirmAccountEmail"
  | "recordTestReceipt"
  | "recordSignedContract"
  | "startSigning"
  | "endSigning"
  | "approveDraft"
  | "markFundsAnnounced"
  | "createNextDraft"
  | "markNextDraftAnnounced"
  | "clearUnpublishedDraft"
  | "recordFunding"
  | "openIfFunded"
  | "markOpenedAnnounced"
  | "settleFundingSource"
  | "recordTransaction"
  | "recordGapTransaction"
  | "reverseGapAnswers"
  | "recordReversal"
  | "recordLateSpend"
  | "markTransactionAnnounced"
  | "markIncomeAnnounced"
  | "holdLeg"
  | "holdReceipt"
  | "recordInternalTransfer"
  | "applyPlanEdit"
  | "publishWeeklyPlan"
  | "openAnomaly"
  | "markAnomalyOpenedAnnounced"
  | "resolveAnomaly"
  | "markAnomalyResolvedAnnounced"
  | "closeAnomaly"
  | "recordAnomalyAnswer"
  | "closeWeek"
  | "reclassifyTransaction"
  | "allocateByDeadline"
  | "markAllocationAnnounced"
  | "applyWeekRecompute"
  | "markOverspendAnnounced"
  | "claimException"
  | "markExceptionAnnounced"
  | "seedPastCycles"
  | "openDebt"
  | "markDebtOpenedAnnounced"
  | "openDebts"
  | "recordIncome"
  | "writeOffDebt"
  | "markDebtWrittenOffAnnounced"
  | "settleDebt"
  | "startCycleClosing"
  | "markCycleClosingAnnounced"
  | "closeCycle"
  | "markCycleCloseAnnounced";

/** Operations of one user that only read the record; they may take or drop a claim. */
type Read =
  | "find"
  | "claimAnnouncement"
  | "releaseAnnouncementClaim"
  | "claimOverspends"
  | "releaseOverspendClaims"
  | "claimExceptionAnnouncements"
  | "releaseExceptionClaims";

type Operation = (userId: string, ...rest: unknown[]) => Promise<unknown>;

export function createPersistentBudgetStore(repository: LedgerRepository): SampleBudgetStore {
  const claims = createStoreClaims();
  const over = (records: (SampleBudgetRecord | undefined)[]) =>
    new MemorySampleBudgetStore(
      new Map(records.flatMap((r) => (r ? [[r.userId, r] as const] : []))),
      claims,
    );
  const call = (
    memory: MemorySampleBudgetStore,
    name: Read | Write,
    args: [string, ...unknown[]],
  ) => (memory[name] as Operation).apply(memory, args);

  // One operation per user at a time, so a claim is never judged on a copy read before the
  // last write. Across processes the repository lock guards the writes.
  const tails = new Map<string, Promise<unknown>>();
  const queued = <T>(userId: string, run: () => Promise<T>): Promise<T> => {
    const next = (tails.get(userId) ?? Promise.resolve()).then(run);
    const tail = next.catch(() => undefined);
    tails.set(userId, tail);
    void tail.then(() => {
      if (tails.get(userId) === tail) tails.delete(userId);
    });
    return next;
  };

  const write = <K extends Write>(name: K) =>
    ((userId: string, ...rest: unknown[]) =>
      queued(userId, () =>
        repository.update(userId, (r) => call(over([r]), name, [userId, ...rest])),
      )) as unknown as SampleBudgetStore[K];
  const read = <K extends Read>(name: K) =>
    ((userId: string, ...rest: unknown[]) =>
      queued(userId, async () =>
        call(over([await repository.read(userId)]), name, [userId, ...rest]),
      )) as unknown as SampleBudgetStore[K];

  return {
    insertIfAbsent: (record) => queued(record.userId, () => repository.insert(record)),
    find: read("find"),
    claimAnnouncement: read("claimAnnouncement"),
    releaseAnnouncementClaim: read("releaseAnnouncementClaim"),
    claimOverspends: read("claimOverspends"),
    releaseOverspendClaims: read("releaseOverspendClaims"),
    claimExceptionAnnouncements: read("claimExceptionAnnouncements"),
    releaseExceptionClaims: read("releaseExceptionClaims"),
    listOwedResolutions: async () => over(await repository.readAll()).listOwedResolutions(),
    listUnknownDeadlineUsers: async () =>
      over(await repository.readAll()).listUnknownDeadlineUsers(),
    listOwedDebtWriteOffs: async () => over(await repository.readAll()).listOwedDebtWriteOffs(),
    deferWeekClose: (deferred) => repository.deferWeekClose(deferred),
    listDeferredWeekCloses: () => repository.listDeferredWeekCloses(),
    removeDeferredWeekClose: (eventId) => repository.removeDeferredWeekClose(eventId),
    markAnnounced: write("markAnnounced"),
    setAccountCode: write("setAccountCode"),
    addAccount: write("addAccount"),
    updateAccount: write("updateAccount"),
    deleteAccount: write("deleteAccount"),
    confirmAccountEmail: write("confirmAccountEmail"),
    recordTestReceipt: write("recordTestReceipt"),
    recordSignedContract: write("recordSignedContract"),
    startSigning: write("startSigning"),
    endSigning: write("endSigning"),
    listSettleUsers: async () => over(await repository.readAll()).listSettleUsers(),
    approveDraft: write("approveDraft"),
    markFundsAnnounced: write("markFundsAnnounced"),
    createNextDraft: write("createNextDraft"),
    markNextDraftAnnounced: write("markNextDraftAnnounced"),
    clearUnpublishedDraft: write("clearUnpublishedDraft"),
    recordFunding: write("recordFunding"),
    openIfFunded: write("openIfFunded"),
    markOpenedAnnounced: write("markOpenedAnnounced"),
    settleFundingSource: write("settleFundingSource"),
    recordTransaction: write("recordTransaction"),
    recordReversal: write("recordReversal"),
    recordGapTransaction: write("recordGapTransaction"),
    reverseGapAnswers: write("reverseGapAnswers"),
    recordLateSpend: write("recordLateSpend"),
    markTransactionAnnounced: write("markTransactionAnnounced"),
    markIncomeAnnounced: write("markIncomeAnnounced"),
    holdLeg: write("holdLeg"),
    holdReceipt: write("holdReceipt"),
    recordInternalTransfer: write("recordInternalTransfer"),
    applyPlanEdit: write("applyPlanEdit"),
    publishWeeklyPlan: write("publishWeeklyPlan"),
    openAnomaly: write("openAnomaly"),
    markAnomalyOpenedAnnounced: write("markAnomalyOpenedAnnounced"),
    resolveAnomaly: write("resolveAnomaly"),
    markAnomalyResolvedAnnounced: write("markAnomalyResolvedAnnounced"),
    closeAnomaly: write("closeAnomaly"),
    recordAnomalyAnswer: write("recordAnomalyAnswer"),
    closeWeek: write("closeWeek"),
    reclassifyTransaction: write("reclassifyTransaction"),
    allocateByDeadline: write("allocateByDeadline"),
    markAllocationAnnounced: write("markAllocationAnnounced"),
    applyWeekRecompute: write("applyWeekRecompute"),
    markOverspendAnnounced: write("markOverspendAnnounced"),
    claimException: write("claimException"),
    markExceptionAnnounced: write("markExceptionAnnounced"),
    seedPastCycles: write("seedPastCycles"),
    openDebt: write("openDebt"),
    markDebtOpenedAnnounced: write("markDebtOpenedAnnounced"),
    openDebts: write("openDebts"),
    recordIncome: write("recordIncome"),
    writeOffDebt: write("writeOffDebt"),
    markDebtWrittenOffAnnounced: write("markDebtWrittenOffAnnounced"),
    settleDebt: write("settleDebt"),
    listCycleCloseUsers: async () => over(await repository.readAll()).listCycleCloseUsers(),
    startCycleClosing: write("startCycleClosing"),
    markCycleClosingAnnounced: write("markCycleClosingAnnounced"),
    closeCycle: write("closeCycle"),
    markCycleCloseAnnounced: write("markCycleCloseAnnounced"),
  };
}
