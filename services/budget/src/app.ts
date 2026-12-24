import { ruleContextOf } from "./rule-context";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "@my-wife/config";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  AnswerBalanceGapRequestSchema,
  AnswerUnknownExpenseRequestSchema,
  ApprovePlanRequestSchema,
  SignContractRequestSchema,
  CategoryCorrectionRequestSchema,
  CategoryWriteRequestSchema,
  CellEditRequestSchema,
  CycleWriteRequestSchema,
  SubmitBalanceSnapshotRequestSchema,
  type EventEnvelope,
  type FundingAccount,
  type SettingKey,
} from "@my-wife/contracts";
import {
  createBalanceCheck,
  MemoryBalanceSnapshotStore,
  type BalanceSnapshotStore,
} from "./balance-check";
import { createServiceApp, type ServiceAppOptions, type ServiceDeps } from "@my-wife/service-kit";
import { registerAccountRoutes } from "./account-routes";
import { createReceiptHandler, createTestReadHandler } from "./accounts";
import { createCategoryQuestionReplyHandler } from "./category-question";
import { createBankEventHandler } from "./bank-event-wiring";
import { createDueCycleCloses } from "./cycle-close-job";
import { createForeignCardHandler } from "./foreign-card";
import { createPenaltySavingsWithdrawalHandler } from "./penalty-savings-withdrawal";
import { createParsedReceiptKeeper, createReceiptFailedHandler } from "./held-receipts";
import { createRefundTransferHandler } from "./refund-wiring";
import { buildFundRequests, createContractSignedHandler, createCycleApprover } from "./approval";
import { createFundingHandler } from "./funding";
import { createCycleSigning } from "./cycle-signing";
import { isSignedDraft } from "./signed-draft";
import { createNextCycleDrafter } from "./next-cycle";
import { buildTransferQr, type TransferQrOptions } from "./transfer-qr";
import { createTransactionHandler, toleranceFromSettings } from "./transactions";
import {
  createPlanPublisher,
  createWeekPlannedHandler,
  parsePublishWeeklyPlanRequest,
} from "./plan-publish";
import { createDueWeekCloses, createWeekClosedHandler } from "./overspend";
import {
  buildCorrectionWeek,
  buildOverLimitRead,
  createTransactionReclassifier,
} from "./over-limit";
import { createExceptionClaimer } from "./exceptions";
import { createDebtCloser, createDebtOpener, createOwedDebtRetry, toDebt } from "./debts";
import {
  createWishlist,
  MemoryWishlistStore,
  readWishlistPool,
  type WishlistStore,
} from "./wishlist";
import {
  createWeeklyMenuService,
  MemoryWeeklyMenuStore,
  type WeeklyMenuStore,
} from "./weekly-menu";
import {
  createGroupExpenseRecorder,
  createIncomeRecorder,
  incomePoolTotalVnd,
} from "./income-pool";
import {
  applyBudgetCellEdit,
  buildBudgetSheet,
  isBudgetSheetTab,
  type BudgetSheetTab,
} from "./budget-sheet";
import { applyCategoryWrite } from "./category-sheet";
import { NO_NEXT_DRAFT, nextDraftView, parseCycleSelector } from "./next-cycle-sheet";
import { t } from "./i18n";
import { applyCycleWrite, buildCycleSection, planIsLocked, planOf } from "./cycle-sheet";
import { withZoneSwitch, zoneSwitchOf } from "./cycle-week";
import { buildOverview, roundingFrom } from "./overview";
import { withConfirmationRows, type ReceiptStateReader } from "./confirmation-anomalies";
import { buildCycleRead } from "./cycle-read";
import { buildHistory, buildHistoryExport, paginate, parsePaging, type History } from "./history";
import type { WeekFault } from "./rules-reader";
import {
  createOwedResolutionRetry,
  createResolutionAnnouncer,
  createUnknownDeadlineJob,
  createUnknownDeadlineSweep,
  createUnknownSpendHandlers,
  type UnknownSpendDeps,
} from "./unknown-spend";
import { validatePlan, validateRuleTerms } from "./plan-checks";
import type { CheckedRuleTerms } from "./rule-terms-reader";
import { buildPlannedTransferList, isPlanSigned, type BankDestination } from "./transfer-list";
import {
  createOnboardingHandler,
  isAccountFunded,
  MemorySampleBudgetStore,
  type SampleBudgetStore,
  timeZoneFrom,
} from "./onboarding";
import {
  createSpecialModeStartedHandler,
  MemorySpecialPeriodStore,
  type SpecialPeriodStore,
} from "./special-periods";

export const SERVICE_NAME = "budget";

export type BudgetDeps = ServiceDeps & {
  store?: SampleBudgetStore;
  /** Balances and gaps of the weekly balance check; in memory without it. */
  balances?: BalanceSnapshotStore;
  /** Sick, travel and holiday periods; in memory without it. */
  specialPeriods?: SpecialPeriodStore;
  /** Made-up accounts in every new draft; only for the demo and tests (MW-379). */
  sampleAccounts?: boolean;
  /** Where the JSON logs go instead of stdout (tests). */
  logStream?: ServiceAppOptions["logStream"];
  /** Time is a parameter so tests can simulate it. */
  now?: () => Date;
  readSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /**
   * Reads the weekly results of `rules` (fault points and the issued fault-tier penalty per week)
   * for the history; throws when `rules` cannot be read. Without it no week has a fault fact.
   */
  readWeekFaults?: (userId: string) => Promise<WeekFault[]>;
  /** Like `readSettings` but throws when identity cannot be read; used for the first draft. */
  readSetupSettings?: (userId: string) => Promise<Partial<Record<SettingKey, unknown>>>;
  /** Rule terms of a cycle (identity, ADR 0127); without it the plan checks skip the rules. */
  readRuleTerms?: (userId: string, cycle: "current" | "next") => Promise<CheckedRuleTerms>;
  publish?: (event: EventEnvelope) => void | Promise<void>;
  wishlistStore?: WishlistStore;
  weeklyMenuStore?: WeeklyMenuStore;
  /** Reads the facts of an unknown receipt from ingest (`receipt.unknown` has no amount). */
  readReceipt?: UnknownSpendDeps["readReceipt"];
  /**
   * Reads the state and facts of a receipt from ingest, to list the ones waiting for template
   * confirmation. Without it, or when it fails, the overview lists receipts as before.
   */
  readReceiptState?: ReceiptStateReader;
  /** Asks ingest whether the user rejected a read, before an unknown expense is booked. */
  isReceiptRejected?: UnknownSpendDeps["isReceiptRejected"];
  /** Overrides of the QR memo limit and service code (defaults live in transfer-qr.ts). */
  qrOptions?: TransferQrOptions;
  /** Optional override of the bank and account number to pay into; default is the account's own. */
  readBankDestination?: (
    userId: string,
    bankAccountId: string,
  ) => Promise<{ bankBin: string; accountNumber: string } | undefined>;
};

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: BudgetDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
    logStream: deps.logStream,
  });
  const store = deps.store ?? new MemorySampleBudgetStore();
  const now = deps.now ?? (() => new Date());
  const onOnboardingStepCompleted = createOnboardingHandler({
    store,
    locale: config.uiLanguage,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    // The first draft must not fall back to defaults when identity is down: it fails and retries.
    readSettings: deps.readSetupSettings ?? deps.readSettings,
    sampleAccounts: deps.sampleAccounts,
  });
  registerAccountRoutes(app, { store, now, newId: randomUUID });
  const specialPeriods = deps.specialPeriods ?? new MemorySpecialPeriodStore();
  app.decorate("onSpecialModeStarted", createSpecialModeStartedHandler(specialPeriods));
  // Event consumers are wired by main.ts (NATS) and the dev runner.
  app.decorate("onOnboardingStepCompleted", onOnboardingStepCompleted);
  const confirmAccount = createReceiptHandler({ store, now });
  const fundAccount = createFundingHandler({
    store,
    now,
    readSettings: deps.readSettings,
    publish: deps.publish ?? (() => undefined),
  });
  const recordTransaction = createTransactionHandler({
    store,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  });
  const recordBankEvent = createBankEventHandler({
    store,
    locale: config.uiLanguage,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  });
  const recordForeignCard = createForeignCardHandler({
    store,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  });
  const recordRefundOrTransfer = createRefundTransferHandler({
    store,
    isReceiptRejected: deps.isReceiptRejected,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  });
  const detectPenaltyWithdrawal = createPenaltySavingsWithdrawalHandler({
    store,
    publish: deps.publish ?? (() => undefined),
  });
  const keepUnbooked = createParsedReceiptKeeper({ store, now });
  const isFunding = async (event: EventEnvelope) => {
    if (event.type !== "receipt.parsed") return false;
    const { payload } = event as EventEnvelope<"receipt.parsed">;
    const record = await store.find(event.userId);
    const same = (x: { bankTransactionRef: string }) =>
      x.bankTransactionRef === payload.bankTransactionRef;
    // One booked as a transfer before it funded still goes on, to publish what it owes.
    return !!record?.fundings.some(same) && !record.transactions.some(same);
  };
  app.decorate("onTestRead", createTestReadHandler({ store, now }));
  const handleParsedReceipt = async (event: EventEnvelope) => {
    await confirmAccount(event);
    await fundAccount(event);
    // A funding receipt is already in the ledger of fundings; booking it again as a transfer
    // or a refund would list it twice and could lower what was spent.
    if (await isFunding(event)) return;
    await recordTransaction(event);
    await recordBankEvent(event);
    await recordForeignCard(event);
    await unknownSpend.onLateCardOrCash(event);
    await recordRefundOrTransfer(event);
    await detectPenaltyWithdrawal(event);
    await keepUnbooked(event);
    // The signature can have been stored while this delivery was still keeping the receipt.
    await signing.settleEarly(event.userId);
  };
  app.decorate("onReceiptParsed", async (event: EventEnvelope) => {
    await handleParsedReceipt(event);
    // A funding or sending-leg mail can arrive after the weekly balance check ran: the gap it
    // caused is evaluated again (MW-346). Declared below; it runs only once the app is built.
    await balanceCheck.recheck(event.userId, now());
  });
  const announceResolution = createResolutionAnnouncer({
    store,
    publish: deps.publish ?? (() => undefined),
  });
  const retryResolutions = createOwedResolutionRetry({
    store,
    announce: announceResolution,
    onError: (err, anomalyId) => app.log.error({ err, anomalyId }, "event retry failed"),
  });
  const runDueWeekCloses = createDueWeekCloses({
    store,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
    onError: (err, eventId) => app.log.error({ err, eventId }, "week close failed"),
  });
  const runCycleCloses = createDueCycleCloses({
    store,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
    onError: (err) => app.log.error({ err }, "cycle close failed"),
  });
  const signing = createCycleSigning({
    store,
    now,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
    readRuleTerms: deps.readRuleTerms,
    warn: (message, fields) => app.log.warn(fields, message),
    // Declared below; it runs only once the app is built.
    onClaimed: (userId) => balanceCheck.recheck(userId, now()),
  });
  app.decorate("runDueCycleCloses", async (at: Date) => {
    await runCycleCloses(at);
    await signing.settleAll();
  });
  const debtCloseDeps = {
    store,
    publish: deps.publish ?? (() => undefined),
    onError: (err: unknown, debtId: string) => app.log.error({ err, debtId }, "event retry failed"),
  };
  const retryDebtWriteOffs = createOwedDebtRetry(debtCloseDeps);
  app.decorate("runOwedEventRetry", async (at: Date) => {
    await runDueWeekCloses(at);
    await retryDebtWriteOffs(at);
    await retryResolutions(at);
  });
  const unknownSpend = createUnknownSpendHandlers({
    announce: announceResolution,
    store,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    // Without an ingest reader the receipt facts are unknown and nothing is opened.
    readReceipt: deps.readReceipt ?? (async () => undefined),
    isReceiptRejected: deps.isReceiptRejected,
    readSettings: deps.readSettings,
  });
  const unknownDeadline = createUnknownDeadlineJob({
    announce: announceResolution,
    store,
    isReceiptRejected: deps.isReceiptRejected,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
    locale: config.uiLanguage,
  });
  /** The deadline books unknown purchases too, which an answered gap may hold (MW-673). */
  const bookUnknownDeadlines: typeof unknownDeadline.run = async (userId, at) => {
    const result = await unknownDeadline.run(userId, at);
    await balanceCheck.settleAnswers(userId, at);
    return result;
  };
  app.decorate(
    "runUnknownDeadlines",
    createUnknownDeadlineSweep({
      store,
      run: bookUnknownDeadlines,
      onError: (err) => app.log.error({ err }, "unknown-deadline job failed"),
    }),
  );
  // Internal job (the gateway forwards only /budget paths): books overdue unknown spend of a user.
  app.post("/jobs/unknown-deadline", async (req, reply) => {
    const userId = (req.body as { userId?: unknown } | null)?.userId;
    if (typeof userId !== "string" || userId === "") {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    return { ok: true, data: await bookUnknownDeadlines(userId, now()) };
  });
  app.decorate("onReceiptUnknown", async (event: EventEnvelope) => {
    await unknownSpend.onReceiptUnknown(event);
    // A purchase that is asked about explains its money too (MW-449, MW-671).
    await balanceCheck.recheck(event.userId, now());
  });
  app.decorate("onReceiptFailed", createReceiptFailedHandler({ store, now }));
  app.decorate("onReplyReceived", async (event: EventEnvelope) => {
    if (!(await categoryReply(event))) await unknownSpend.onReplyReceived(event);
    // The reply can book a purchase that an answer to a balance gap already counted (MW-673).
    await balanceCheck.settleAnswers(event.userId, now());
  });
  // Web answer to an open unknown expense (ADR 0062): the same booking as the chat reply.
  const ANSWER_ERRORS = {
    not_found: [404, "budget.anomaly_not_found"],
    // The same answer for the web: the expense no longer waits for a category.
    receipt_rejected: [404, "budget.anomaly_not_found"],
    category_not_offered: [400, "budget.category_not_offered"],
    already_answered: [409, "budget.anomaly_already_answered"],
    not_running: [409, "budget.cycle_not_running"],
  } as const;
  app.post("/budget/anomalies/:id/category", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = AnswerUnknownExpenseRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const { id } = req.params as { id: string };
    const result = await unknownSpend.answer(userId, id, body.data.categoryId);
    if (result.status !== "booked") {
      const [status, code] = ANSWER_ERRORS[result.status];
      return reply.code(status).send({ ok: false, error: { code } });
    }
    // As above. A failure here does not undo the booking; the next receipt or check repeats it.
    await balanceCheck
      .settleAnswers(userId, now())
      .catch((err) => app.log.error({ err }, "gap answer reversal failed"));
    const { categoryId, transactionId } = result;
    return { ok: true, data: { anomalyId: id, categoryId, transactionId } };
  });
  const recordSigned = createContractSignedHandler({ store });
  app.decorate("onContractSigned", async (event: EventEnvelope) => {
    await recordSigned(event);
    if (event.type === "contract.signed") await signing.settle(event.userId);
  });
  app.decorate(
    "onWeekClosed",
    createWeekClosedHandler({
      store,
      now,
      newId: randomUUID,
      publish: deps.publish ?? (() => undefined),
      readSettings: deps.readSettings,
    }),
  );
  const debts = createDebtOpener({
    store,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  });
  const debtCloser = createDebtCloser({ ...debtCloseDeps, now, newId: randomUUID });
  // Debt ledger (spec 10 section 6): list, open a loan to a friend or a borrow, and close one.
  app.get("/budget/debts", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    return { ok: true, data: { debts: (record?.debts ?? []).map(toDebt) } };
  });
  app.post("/budget/debts", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await debts.open(userId, req.body);
    if (!result.ok) {
      return reply.code(result.error.code === "budget.cycle_not_found" ? 404 : 400).send(result);
    }
    return reply.code(201).send(result);
  });
  const closeDebt =
    (close: typeof debtCloser.writeOff) => async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      const result = await close(userId, (req.params as { id: string }).id);
      if (result.ok) return result;
      return reply.code(result.error.code === "budget.debt_not_found" ? 404 : 409).send(result);
    };
  app.post("/budget/debts/:id/write-off", closeDebt(debtCloser.writeOff));
  app.post("/budget/debts/:id/paid", closeDebt(debtCloser.markPaid));

  // Wishlist (spec 10 section 10): items with progress from the future-purchases savings.
  const wishlist = createWishlist({
    store: deps.wishlistStore ?? new MemoryWishlistStore(),
    now,
    newId: randomUUID,
    readPool: async (userId) => readWishlistPool(await store.find(userId)),
  });
  app.get("/budget/wishlist", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    return wishlist.list(userId);
  });
  app.post("/budget/wishlist", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await wishlist.add(userId, req.body);
    return reply.code(result.ok ? 201 : 400).send(result);
  });
  app.post("/budget/wishlist/:id/bought", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await wishlist.markBought(userId, (req.params as { id: string }).id);
    if (result.ok) return result;
    const code = result.error.code;
    return reply.code(code === "budget.wishlist_item_not_found" ? 404 : 409).send(result);
  });

  // Weekly menu and shopping list (spec 10 section 4): code fits the estimate to the food limit.
  const weeklyMenu = createWeeklyMenuService({
    store,
    menus: deps.weeklyMenuStore ?? new MemoryWeeklyMenuStore(),
    now,
    readSettings: deps.readSettings,
  });
  const menuStatus = (code: string) =>
    code === "budget.cycle_not_found" || code === "budget.menu_not_found" ? 404 : 400;
  app.post("/budget/weekly-menu", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await weeklyMenu.generate(userId, req.body);
    return reply.code(result.ok ? 201 : menuStatus(result.error.code)).send(result);
  });
  app.get("/budget/weekly-menu", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const weekIndex = Number((req.query as { weekIndex?: string }).weekIndex);
    if (!Number.isSafeInteger(weekIndex) || weekIndex < 1) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const result = await weeklyMenu.get(userId, weekIndex);
    return result.ok ? result : reply.code(menuStatus(result.error.code)).send(result);
  });

  // Shared expenses and the income pool (spec 10 section 6).
  const poolDeps = {
    store,
    now,
    newId: randomUUID,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  };
  const groupExpenses = createGroupExpenseRecorder(poolDeps);
  const incomeRecorder = createIncomeRecorder(poolDeps);
  app.post("/budget/group-expenses", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await groupExpenses.record(userId, req.body);
    if (!result.ok) {
      return reply.code(result.error.code === "budget.cycle_not_found" ? 404 : 400).send(result);
    }
    return reply.code(201).send(result);
  });
  app.get("/budget/income-pool", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    const entries = record?.incomePool ?? [];
    return {
      ok: true,
      data: {
        totalVnd: incomePoolTotalVnd(entries),
        entries: entries.map((e) => ({
          id: e.id,
          amountVnd: e.amountVnd,
          payer: e.payer,
          receivedAt: e.receivedAt,
          allocatedCycleId: e.allocatedCycleId,
        })),
      },
    };
  });
  app.post("/budget/income", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await incomeRecorder.record(userId, req.body);
    if (!result.ok) {
      return reply.code(result.error.code === "budget.cycle_not_found" ? 404 : 400).send(result);
    }
    return reply.code(201).send(result);
  });

  // Exceptions (spec 10 section 8): claimed before the week closes, funded from the contingency
  // fund at close.
  const claimException = createExceptionClaimer({
    store,
    now,
    newId: randomUUID,
    readSettings: deps.readSettings,
  });
  const EXCEPTION_STATUS: Record<string, number> = {
    "budget.cycle_not_found": 404,
    "budget.category_not_found": 404,
    "budget.cycle_not_running": 409,
    "budget.week_not_open": 409,
    "budget.exception_already_claimed": 409,
    "budget.exception_limit_reached": 409,
    "budget.exception_not_allowed": 400,
  };
  app.post("/budget/exceptions", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = req.body as { categoryId?: unknown; weekIndex?: unknown } | null;
    const weekIndex = body?.weekIndex;
    if (
      typeof body?.categoryId !== "string" ||
      body.categoryId === "" ||
      (weekIndex !== undefined && (!Number.isInteger(weekIndex) || (weekIndex as number) < 1))
    ) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const result = await claimException(userId, {
      categoryId: body.categoryId,
      weekIndex: weekIndex as number | undefined,
    });
    if (!result.ok) return reply.code(EXCEPTION_STATUS[result.error.code] ?? 400).send(result);
    return reply.code(201).send(result);
  });

  // Weekly balance check (spec 10 section 9): the user submits the balance of each account.
  const balanceCheck = createBalanceCheck({
    store,
    snapshots: deps.balances ?? new MemoryBalanceSnapshotStore(),
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
    isReceiptRejected: deps.isReceiptRejected,
    locale: config.uiLanguage,
  });
  app.post("/budget/balance-snapshots", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const parsed = SubmitBalanceSnapshotRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    return { ok: true, data: await balanceCheck.run(userId, [parsed.data], now()) };
  });

  // Web answer to a missing receipt found by the balance check (ADR 0109).
  const GAP_ERRORS = {
    not_found: [404, "budget.anomaly_not_found"],
    category_not_offered: [400, "budget.category_not_offered"],
    not_running: [409, "budget.cycle_not_running"],
    gap_changed: [409, "budget.gap_changed"],
  } as const;
  app.post<{ Params: { id: string } }>("/budget/anomalies/:id/balance-gap", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = AnswerBalanceGapRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const result = await balanceCheck.answerGap(userId, req.params.id, body.data, now());
    if (result.status !== "booked") {
      const [status, code] = GAP_ERRORS[result.status];
      return reply.code(status).send({ ok: false, error: { code } });
    }
    const { categoryId, transactionId, amountVnd } = result;
    return { ok: true, data: { anomalyId: req.params.id, categoryId, transactionId, amountVnd } };
  });

  app.decorate(
    "onWeekPlanned",
    createWeekPlannedHandler({
      store,
      now,
      publish: deps.publish ?? (() => undefined),
    }),
  );

  const approveCycle = createCycleApprover({
    store,
    now,
    publish: deps.publish ?? (() => undefined),
  });
  const STATUS: Record<string, number> = {
    "budget.cycle_not_found": 404,
    "budget.cycle_not_draft": 409,
    "budget.previous_cycle_not_closed": 409,
    "budget.contract_not_signed": 409,
    "budget.account_unconfirmed": 409,
    "budget.plan_invalid": 409,
  }; // Internal (not behind the gateway): `rules` asks before it stores a contract (MW-545).
  app.post("/internal/cycle-sign/begin", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = SignContractRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const refusal = await signing.begin(userId, body.data.cycleId);
    if (!refusal) return { ok: true, data: {} };
    const status =
      refusal.code === "budget.cycle_not_found"
        ? 404
        : refusal.code === "budget.terms_unavailable"
          ? 503
          : 409;
    return reply.code(status).send({ ok: false, error: refusal });
  });
  app.post("/internal/cycle-sign/end", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const { cycleId, contract } = (req.body ?? {}) as {
      cycleId?: unknown;
      contract?: { id?: unknown; signedAt?: unknown } | null;
    };
    const { id, signedAt } = contract ?? {};
    const valid = typeof id === "string" && typeof signedAt === "string";
    if (typeof cycleId !== "string" || (contract && !valid)) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    await signing.end(userId, cycleId, valid ? { id, signedAt } : undefined);
    return { ok: true, data: {} };
  });

  const approvedAnswer = async (
    userId: string,
    { cycleId, commitmentId }: { cycleId: string; commitmentId: string },
  ) => {
    const record = await store.find(userId);
    const cycle = record?.cycle;
    const approved = cycle?.state === "awaiting_funds" || cycle?.state === "running";
    if (!record || !approved || !record.fundsAnnounced) return undefined;
    if (cycle.id !== cycleId || cycle.commitmentId !== commitmentId) return undefined;
    const transfers = buildFundRequests({
      sequence: cycle.sequence,
      accounts: record.accounts,
      categories: record.categories,
    });
    return { ok: true, data: { cycle, transfers } };
  };
  // The gateway has verified the session and forwards the user id (see decisions.md).
  app.post("/budget/cycles/approve", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = ApprovePlanRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const result = await approveCycle({ userId, ...body.data });
    // Signing approves on its own (MW-545): asking again for the same contract is not an error.
    if (!result.ok && result.error.code === "budget.cycle_not_draft") {
      const done = await approvedAnswer(userId, body.data);
      if (done) return done;
    }
    if (!result.ok) return reply.code(STATUS[result.error.code] ?? 400).send(result);
    return result;
  });
  const draftNextCycle = createNextCycleDrafter({
    store,
    now,
    newId: () => randomUUID(),
    publish: deps.publish ?? (() => undefined),
  });
  app.post("/budget/cycles/next-draft", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const result = await draftNextCycle({ userId });
    if (!result.ok) {
      const status = result.error.code === "budget.cycle_not_found" ? 404 : 409;
      return reply.code(status).send(result);
    }
    return result;
  });
  // The checks box: every problem of the plan of the selected cycle with a link to its field.
  app.get("/budget/plan/checks", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const selector = parseCycleSelector((req.query as { cycle?: unknown }).cycle);
    if (!selector) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const found = await store.find(userId);
    if (!found) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const record = selector === "next" ? nextDraftView(found) : found;
    if (!record) return reply.code(404).send({ ok: false, error: { code: NO_NEXT_DRAFT } });
    const problems = validatePlan(record).problems;
    if (deps.readRuleTerms) {
      try {
        problems.push(...validateRuleTerms(await deps.readRuleTerms(userId, selector)));
      } catch (err) {
        req.log.warn({ err: (err as Error).message }, "rule terms unavailable");
        return reply.code(503).send({ ok: false, error: { code: "budget.terms_unavailable" } });
      }
    }
    return { ok: true, data: { ok: problems.length === 0, problems } };
  });
  const publishPlan = createPlanPublisher({
    store,
    now,
    publish: deps.publish ?? (() => undefined),
  });
  const PLAN_STATUS: Record<string, number> = {
    "budget.cycle_not_found": 404,
    "budget.category_not_found": 404,
    "budget.cycle_not_running": 409,
    "budget.week_already_published": 409,
  };
  // Internal write route: the weekly plan's planned items enter the budget record here.
  app.post("/budget/weekly-plan", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = parsePublishWeeklyPlanRequest(req.body);
    if (!body) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const result = await publishPlan({ userId, ...body });
    if (!result.ok) return reply.code(PLAN_STATUS[result.error.code] ?? 400).send(result);
    return result;
  });
  // Read route for the onboarding review; the path keeps the gateway's `/budget` prefix.
  app.get("/budget/sample-cycle", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    if (!record) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    return {
      ok: true,
      data: {
        cycle: record.cycle,
        categories: record.categories,
        ...(record.penaltySavingsUnlock
          ? { penaltySavingsUnlock: record.penaltySavingsUnlock }
          : {}),
      },
    };
  });
  // Internal (not behind the gateway): identity reads it for the rule terms of a cycle (ADR 0127).
  app.get("/internal/rule-context", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    return { ok: true, data: ruleContextOf(await store.find(userId)) };
  });
  // Read route for the budget page; the response schema is `BudgetOverviewResponse` (ADR 0012).
  app.get("/budget/overview", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    if (!record) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const data = buildOverview(
      withZoneSwitch(record, zoneSwitchOf(settings)),
      now(),
      roundingFrom(settings),
      timeZoneFrom(settings),
    );
    data.anomalies.push(...(await balanceCheck.gapAnomalies(userId, record)));
    if (deps.readReceiptState) {
      data.anomalies = await withConfirmationRows(
        record,
        data.anomalies,
        deps.readReceiptState,
        deps.isReceiptRejected,
        // The rows may be incomplete: notify then keeps the action items it has (ADR 0144).
        () => reply.header("x-receipt-state", "unavailable"),
      );
    }
    return { ok: true, data };
  });
  // One cycle, also a closed one, so `rules` can issue the penalty of a cycle no longer in force (ADR 0090).
  app.get<{ Params: { cycleId: string } }>("/budget/cycles/:cycleId", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    const data = record && buildCycleRead(record, req.params.cycleId);
    if (!data) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    return { ok: true, data };
  });
  // Over-limit list (spec 12 section 3): excess per closed week and the deduction it caused.
  app.get("/budget/over-limit", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    if (!record) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const view = withZoneSwitch(record, zoneSwitchOf(settings));
    return { ok: true, data: { items: buildOverLimitRead(view, timeZoneFrom(settings)) } };
  });
  // History summaries per closed week and per cycle (spec 10 section 2), newest first, paginated.
  // Fault points and the fault penalty come from `rules` (ADR 0098); an unreadable `rules` is a 502.
  const historyOf = async (userId: string, withTransactions = false) => {
    const record = await store.find(userId);
    if (!record) return undefined;
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const faults = await deps.readWeekFaults?.(userId);
    const trialWeeks = settings["trial.weeks"];
    const facts = {
      weekFaults: new Map((faults ?? []).map((f) => [f.firstDay, f])),
      specialPeriods: await specialPeriods.list(userId),
      ...(Number.isSafeInteger(trialWeeks) && (trialWeeks as number) > 0
        ? { trialWeeks: trialWeeks as number }
        : {}),
    };
    const build = withTransactions ? buildHistoryExport : buildHistory;
    const view = withZoneSwitch(record, zoneSwitchOf(settings));
    return build(view, roundingFrom(settings), timeZoneFrom(settings), facts);
  };
  /** Runs `read` for the gateway user; 401 without a user, 404 without a cycle, 502 without rules. */
  const historyRoute =
    (read: (history: History, query: unknown) => unknown, withPaging = true) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      const paging = parsePaging(withPaging ? req.query : {});
      if (!paging) return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
      let history: History | undefined;
      try {
        history = await historyOf(userId, !withPaging);
      } catch {
        return reply.code(502).send({ ok: false, error: { code: "source_unavailable" } });
      }
      if (!history) {
        return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
      }
      return { ok: true, data: read(history, paging) };
    };
  const paged =
    (kind: "weeks" | "cycles") =>
    (history: History, paging: unknown): unknown => {
      const { page, pageSize } = paging as { page: number; pageSize: number };
      const rows: readonly unknown[] = history[kind];
      return paginate(rows, page, pageSize);
    };
  app.get("/budget/history/weeks", historyRoute(paged("weeks")));
  app.get("/budget/history/cycles", historyRoute(paged("cycles")));
  // The whole history without paging: the data the `sync` service reads to export to Google Sheets.
  app.get(
    "/budget/history/export",
    historyRoute((history) => history, false),
  );
  // Corrects the category of a transaction; a closed week is recomputed with an audit record.
  const reclassifyTransaction = createTransactionReclassifier({
    store,
    now,
    publish: deps.publish ?? (() => undefined),
    readSettings: deps.readSettings,
  });
  const categoryReply = createCategoryQuestionReplyHandler({
    store,
    reclassify: reclassifyTransaction,
  });
  app.post("/budget/transactions/:id/category", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = CategoryCorrectionRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const { id } = req.params as { id: string };
    const result = await reclassifyTransaction(userId, id, body.data.categoryId);
    if (result === "not_found" || result === "category_not_found") {
      return reply.code(404).send({ ok: false, error: { code: `budget.${result}` } });
    }
    if (result === "not_allowed") {
      return reply.code(409).send({ ok: false, error: { code: "budget.reclassify_not_allowed" } });
    }
    const record = await store.find(userId);
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const week = record
      ? buildCorrectionWeek(
          withZoneSwitch(record, zoneSwitchOf(settings)),
          id,
          timeZoneFrom(settings),
        )
      : null;
    return { ok: true, data: { result, week } };
  });
  // Budget sheet (ADR 0015): five tabs, and writes to plan cells only.
  app.get("/budget/sheet", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const tab = (req.query as { tab?: unknown }).tab;
    if (tab !== undefined && !isBudgetSheetTab(tab)) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const selector = parseCycleSelector((req.query as { cycle?: unknown }).cycle);
    if (!selector) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const found = await store.find(userId);
    if (!found) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const record = selector === "next" ? nextDraftView(found) : found;
    if (!record) return reply.code(404).send({ ok: false, error: { code: NO_NEXT_DRAFT } });
    const settings = (await deps.readSettings?.(userId)) ?? {};
    return {
      ok: true,
      data: buildBudgetSheet(
        withZoneSwitch(record, zoneSwitchOf(settings)),
        now(),
        roundingFrom(settings),
        tab as BudgetSheetTab | undefined,
        timeZoneFrom(settings),
      ),
    };
  });
  // Cycle plan writes (B-26): total, split mode, week limits, move the rest. The cap is decided here.
  app.post("/budget/sheet/cycle", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const parsed = CycleWriteRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const selector = parseCycleSelector((req.query as { cycle?: unknown }).cycle);
    if (!selector) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const found = await store.find(userId);
    if (!found) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const record = selector === "next" ? nextDraftView(found) : found;
    if (!record) return reply.code(404).send({ ok: false, error: { code: NO_NEXT_DRAFT } });
    if (planIsLocked(record)) {
      return reply.code(409).send({ ok: false, error: { code: "budget.plan_locked" } });
    }
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const rounding = roundingFrom(settings);
    const result = applyCycleWrite(planOf(record, rounding), rounding, parsed.data);
    if (!result.ok) {
      const status = result.error === "budget.week_not_found" ? 404 : 409;
      return reply.code(status).send({ ok: false, error: { code: result.error } });
    }
    const at = now();
    const written = await store.applyPlanEdit(
      userId,
      {
        kind: "cycle_plan",
        plan: result.plan,
        ...(selector === "next" ? { scope: "next" as const } : {}),
      },
      at,
    );
    if (written === "locked") {
      return reply.code(409).send({ ok: false, error: { code: "budget.plan_locked" } });
    }
    if (written !== "applied") {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const savedFound = await store.find(userId);
    const saved =
      (selector === "next" && savedFound ? nextDraftView(savedFound) : savedFound) ?? record;
    return {
      ok: true,
      data: {
        stored: result.stored,
        capped: result.capped,
        requested: result.requested,
        cycle: buildCycleSection(
          withZoneSwitch(saved, zoneSwitchOf(settings)),
          at,
          rounding,
          timeZoneFrom(settings),
        ),
      },
    };
  });
  // Category writes (B-27): set a field, add, delete, spread the rest. Caps and splits happen here.
  app.post("/budget/sheet/categories", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const parsed = CategoryWriteRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const selector = parseCycleSelector((req.query as { cycle?: unknown }).cycle);
    if (!selector) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const found = await store.find(userId);
    if (!found) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const record = selector === "next" ? nextDraftView(found) : found;
    if (!record) return reply.code(404).send({ ok: false, error: { code: NO_NEXT_DRAFT } });
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const rounding = roundingFrom(settings);
    const outcome = applyCategoryWrite(record, parsed.data, {
      roundingVnd: rounding,
      newId: randomUUID,
      // The web says which language the user reads; the server language is only the fallback.
      newName: t("budget.sheet.new_category", parseLocale(req.query) ?? config.uiLanguage),
    });
    if (outcome.status === "not_found") {
      return reply.code(404).send({ ok: false, error: { code: "budget.category_not_found" } });
    }
    if (outcome.status === "error") {
      return reply.code(409).send({ ok: false, error: { code: outcome.code } });
    }
    if (outcome.status === "rejected") {
      const { reason, offer } = outcome;
      const status = reason === "validation_failed" ? 400 : 409;
      return reply.code(status).send({
        ok: false,
        error: {
          code: `budget.${reason}`,
          details: offer ? { reason, offer } : { reason },
        },
      });
    }
    const at = now();
    const written = await store.applyPlanEdit(
      userId,
      selector === "next" ? { ...outcome.edit, scope: "next" } : outcome.edit,
      at,
    );
    if (written === "locked") {
      return reply.code(409).send({ ok: false, error: { code: "budget.plan_locked" } });
    }
    if (written !== "applied") {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const savedFound = await store.find(userId);
    const saved =
      (selector === "next" && savedFound ? nextDraftView(savedFound) : savedFound) ?? record;
    const sheet = buildBudgetSheet(
      withZoneSwitch(saved, zoneSwitchOf(settings)),
      at,
      rounding,
      "categories",
      timeZoneFrom(settings),
    );
    return {
      ok: true,
      data: {
        stored: outcome.stored,
        capped: outcome.capped,
        requested: outcome.requested,
        rows: sheet.tabs.categories ?? [],
      },
    };
  });
  app.post("/budget/sheet/cells", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const parsed = CellEditRequestSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.sheet !== "budget" || !parsed.data.entityId) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const selector = parseCycleSelector((req.query as { cycle?: unknown }).cycle);
    if (!selector) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    if (selector === "next") {
      const found = await store.find(userId);
      if (!found?.nextDraft) {
        return reply.code(404).send({ ok: false, error: { code: NO_NEXT_DRAFT } });
      }
    }
    const result = await applyBudgetCellEdit(
      store,
      userId,
      {
        tab: parsed.data.tab,
        entityId: parsed.data.entityId,
        field: parsed.data.field,
        value: parsed.data.value,
        cycle: selector,
      },
      now(),
    );
    if (result.status === "not_found") {
      return reply.code(404).send({ ok: false, error: { code: "budget.cell_entity_not_found" } });
    }
    return { ok: true, data: result };
  });
  // The transfer list of a signed plan: each planned transfer with its code and VietQR payload.
  app.get("/budget/transfers", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const record = await store.find(userId);
    if (!record) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    if (!isPlanSigned(record)) {
      return reply.code(409).send({ ok: false, error: { code: "budget.plan_not_signed" } });
    }
    // A draft that still waits for an account gets no transfer list and no QR code.
    const entered = new Set(record.accounts.map((a) => a.id));
    if (
      record.cycle.state === "draft" &&
      record.categories.some((c) => !entered.has(c.bankAccountId))
    ) {
      return reply.code(409).send({ ok: false, error: { code: "budget.plan_invalid" } });
    }
    const destinations = new Map<string, BankDestination>();
    for (const account of record.accounts) {
      const destination = (await deps.readBankDestination?.(userId, account.id)) ?? {
        bankBin: account.bankBin,
        accountNumber: account.accountNumber,
      };
      destinations.set(account.id, destination);
    }
    const settings = (await deps.readSettings?.(userId)) ?? {};
    const transfers = buildPlannedTransferList(
      record,
      destinations,
      toleranceFromSettings(settings),
      deps.qrOptions,
    );
    return { ok: true, data: { cycle: record.cycle, transfers } };
  });
  // The funding list of the current cycle or of the drafted next one (ADR 0126).
  app.get("/budget/funding", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const selector = parseCycleSelector((req.query as { cycle?: unknown }).cycle);
    if (!selector) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const found = await store.find(userId);
    if (!found) {
      return reply.code(404).send({ ok: false, error: { code: "budget.cycle_not_found" } });
    }
    const next = selector === "next";
    const record = next ? nextDraftView(found) : found;
    if (!record) return reply.code(404).send({ ok: false, error: { code: NO_NEXT_DRAFT } });
    // A draft has no transfers yet; every later state keeps the list readable (demo, history).
    if (!next && record.cycle.state === "draft") {
      return reply
        .code(409)
        .send({ ok: false, error: { code: "budget.cycle_not_awaiting_funds" } });
    }
    const transfers = buildFundRequests({
      sequence: record.cycle.sequence,
      accounts: record.accounts,
      categories: record.categories,
    });
    const accounts: FundingAccount[] = [];
    const unsigned = next && !isSignedDraft(record, record.cycle);
    for (const t of transfers) {
      const account = record.accounts.find((a) => a.id === t.bankAccountId)!;
      const row = {
        bankAccountId: t.bankAccountId,
        name: account.name,
        code: account.code,
        requiredVnd: t.requiredVnd,
        memo: t.memo,
      };
      // The amounts of an unsigned next cycle are not final: nothing is funded and no QR (Q-CA).
      if (unsigned) {
        accounts.push({ ...row, funded: false });
        continue;
      }
      const destination = (await deps.readBankDestination?.(userId, t.bankAccountId)) ?? {
        bankBin: account.bankBin,
        accountNumber: account.accountNumber,
      };
      accounts.push({
        ...row,
        // Same rule as the cycle opening: nothing to transfer, or receipts covering the amount.
        funded: isAccountFunded(record.fundings, record.cycle.id, t.bankAccountId, t.requiredVnd),
        ...(destination && t.requiredVnd > 0
          ? {
              qrPayload: buildTransferQr(
                { ...destination, amountVnd: t.requiredVnd, memo: t.memo },
                deps.qrOptions,
              ),
            }
          : {}),
      });
    }
    return { ok: true, data: { cycle: record.cycle, accounts } };
  });
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Consumer of `onboarding.step_completed`; wired to NATS by main.ts. */
    onOnboardingStepCompleted: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `receipt.parsed`; confirms the account the receipt resolves to. */
    onReceiptParsed: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `receipt.test_read`; confirms the tested bank account. */
    onTestRead: (event: EventEnvelope) => Promise<void>;
    /** Publishes the events still owed after a failed publish; run on a timer by main.ts. */
    runOwedEventRetry: (now: Date) => Promise<void>;
    /** Moves every cycle whose end has passed to `closing` and closes it (spec 10 section 3). */
    runDueCycleCloses: (now: Date) => Promise<void>;
    /** Books or closes the due unknown spend of every user; the scheduler calls it (#1000). */
    runUnknownDeadlines: (now: Date) => Promise<void>;
    /** Consumer of `receipt.unknown`; opens an anomaly and asks for a category. */
    onReceiptUnknown: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `receipt.failed`; lists the receipt for the user, with no amount. */
    onReceiptFailed: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `notify.reply_received`; books the answered anomaly. */
    onReplyReceived: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `contract.signed`; records the signature and approves what is due. */
    onContractSigned: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `week.closed`; detects overspending once per week, when the week has ended. */
    onWeekClosed: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `week.planned`; publishes the approved planned items of the week. */
    onWeekPlanned: (event: EventEnvelope) => Promise<void>;
    onSpecialModeStarted: (event: EventEnvelope) => Promise<void>;
  }
}

/** The `locale` query value of a request, when it names a supported language. */
function parseLocale(query: unknown): "vi" | "en" | undefined {
  const locale = (query as { locale?: unknown }).locale;
  return locale === "vi" || locale === "en" ? locale : undefined;
}
