import type { AppConfig } from "@my-wife/config";
import {
  AnswerFaultRequestSchema,
  FaultStatusSchema,
  FaultTypeSchema,
  parseEvent,
  SETTINGS,
  SignContractRequestSchema,
  type EventEnvelope,
  type EventPayload,
  type FaultType,
  RuleTermsCycleSchema,
  type RuleTerms,
  type RuleTermsCycle,
} from "@my-wife/contracts";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import {
  createCycleContractService,
  InMemoryCycleContractStore,
  type CycleContractStore,
} from "./cycle-contract";
import { localDay, userWeekOf, type WeekCalendar } from "./user-week";
import {
  buildContractSummary,
  isPlaceholderSummary,
  createContractService,
  InMemoryContractStore,
  SigningRefusedError,
  type SigningGate,
  type ContractSettings,
  type ContractStore,
  type ContractSummary,
} from "./contract";
import {
  createEvidenceService,
  InMemoryEvidenceStore,
  type EvidenceReader,
  type EvidenceSettings,
  type EvidenceStore,
  buildEvidenceCatalogue,
} from "./evidence";
import { createEvidenceUploads } from "./evidence-upload";
import {
  countsTowardWeek,
  countsTowardWeekPoints,
  overlappingSpecialPeriods,
  createFaultService,
  DEFAULT_FAULT_SETTINGS,
  faultPageKey,
  InMemoryFaultStore,
  toPublicFault,
  type FaultLedgerEntry,
  type FaultServiceDeps,
  type FaultSettings,
  type FaultStore,
} from "./fault";
import { isRoutineFault } from "./routine-fault";
import {
  createPenaltyService,
  DEFAULT_PENALTY_SETTINGS,
  InMemoryPenaltyStore,
  type PenaltyServiceDeps,
  type PenaltySettings,
  type PenaltyStore,
} from "./penalty";
import { InMemoryPenaltyDebtStore, type PenaltyDebtStore } from "./penalty-source";
import {
  createTrialService,
  InMemoryTrialStore,
  type SettlementLine,
  type TrialSettings,
  type TrialStore,
} from "./trial";

import {
  createWeeklyPenaltyService,
  InMemoryWeeklyPenaltyStore,
  userWeekWindow,
  weekWindow,
  type WeeklyPenaltyStore,
} from "./weekly-fault-penalty";
import { CycleNotFoundError } from "./budget-readers";
import { buildWeeklyPenaltyRows } from "./weekly-penalty-rows";
import {
  DEFAULT_WEEKLY_PENALTY_SETTINGS,
  previewPenalty,
  type WeeklyPenaltySettings,
} from "./weekly-penalty";
import { defaultWeekClose } from "./fault-lifecycle";
import {
  carriedCleanWeeks,
  computeRewardProgress,
  createRewardService,
  DEFAULT_REWARD_SETTINGS,
  withSignedReward,
  listUnlockedRewards,
  InMemoryRewardStore,
  type RewardSettings,
  type RewardStore,
} from "./reward";

export const SERVICE_NAME = "rules";

/** The typed answer: reason text, the chosen evidence kind and the files; null when malformed. */
function parseTypedAnswerBody(raw: unknown) {
  const parsed = AnswerFaultRequestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

type AnswerFaultBody = {
  reasonRef: string | null;
  files: { name: string; mimeType: string; dataBase64: string }[];
};

function parseAnswerBody(raw: unknown): AnswerFaultBody | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { reasonRef, files } = raw as Record<string, unknown>;
  if (reasonRef !== null && (typeof reasonRef !== "string" || reasonRef === "")) return null;
  if (!Array.isArray(files)) return null;
  const out: AnswerFaultBody["files"] = [];
  for (const f of files) {
    if (typeof f !== "object" || f === null) return null;
    const { name, mimeType, dataBase64 } = f as Record<string, unknown>;
    if (typeof name !== "string" || typeof mimeType !== "string") return null;
    if (typeof dataBase64 !== "string" || dataBase64 === "") return null;
    out.push({ name, mimeType, dataBase64 });
  }
  return { reasonRef: reasonRef ?? null, files: out };
}

export type RulesDeps = ServiceDeps & {
  publish?: (event: EventEnvelope) => void | Promise<void>;
  contractStore?: ContractStore;
  /** `budget` checks the plan before a cycle is signed (ADR 0129). Without it none is checked. */
  signingGate?: SigningGate;
  /** Tiers, weekly cap and unlock setting recorded at signing; registry defaults when absent. */
  readContractSettings?: (userId: string, cycleId?: string) => Promise<ContractSettings>;
  /**
   * Makes the values written for a signed cycle the settings in force (identity, ADR 0127).
   * Identity does nothing unless that cycle is signed and current, so it is safe to repeat.
   */
  applyPendingTerms?: (userId: string, cycleId: string) => Promise<void>;
  /**
   * The rule terms of a cycle for the penalty preview (identity, ADR 0127); null when there is no
   * next draft. Without it no preview is computed.
   */
  readRuleTerms?: (userId: string, cycle: RuleTermsCycle) => Promise<RuleTerms | null>;
  /** The default unlock date of penalty savings (budget); unrecorded when absent. */
  readDefaultSavingsUnlock?: (
    userId: string,
  ) => Promise<ContractSummary["penaltySavingsUnlock"] | undefined>;
  now?: () => Date;
  trialStore?: TrialStore;
  penaltyStore?: PenaltyStore;
  /** Reads the user's penalty settings (identity `GET /settings`); registry defaults when absent. */
  readPenaltySettings?: (userId: string, cycleId?: string) => Promise<PenaltySettings>;
  faultStore?: FaultStore;
  /** Whether the bus still holds an event published up to then; absent without a bus in between. */
  reasonsConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  /** The same for the events that waive faults (incidents and special modes) alone. */
  waiversConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  /** Whether the routine events, which may take a fault back, are read up to a time. */
  withdrawalsConsumedUpTo?: (upTo: Date) => Promise<boolean>;
  /** Fault settings in force at the given time (identity `GET /settings`); registry defaults when absent. */
  readFaultSettings?: (userId: string, at: Date) => Promise<FaultSettings>;
  /** Asks for the reason of a routine fault through `notify`; without it none is ever silent. */
  askReason?: FaultServiceDeps["askReason"];
  /** Resolves the `MW-PH-...` payment code (cycle sequence and category code live in budget). */
  resolveTransferCode?: PenaltyServiceDeps["resolveTransferCode"];
  /**
   * Tells whether a parsed account hint (trailing digits) is the user's penalty savings account
   * (budget account of kind `penalty_savings`). Defaults to the seeded code `PEN`.
   */
  isPenaltySavingsAccount?: PenaltyServiceDeps["isPenaltySavingsAccount"];
  /** Penalty debt carried over (source exhaustion); in memory when absent. */
  penaltyDebtStore?: PenaltyDebtStore;
  /** The user's `want` categories with unspent limit (budget); no allocation when absent. */
  readWantList?: PenaltyServiceDeps["readWantList"];
  /** Names of the user's categories of any cycle, by id (budget); names are null when absent. */
  readCategoryNames?: (
    userId: string,
    categoryIds: readonly string[],
  ) => Promise<Record<string, string>>;
  /** Weekly computations (one per user and week); in memory when absent. */
  weeklyPenaltyStore?: WeeklyPenaltyStore;
  /** Fault thresholds and weekly cap in force (identity `GET /settings`); registry defaults when absent. */
  readWeeklyPenaltySettings?: (userId: string, at: Date) => Promise<WeeklyPenaltySettings>;
  /** Clean-week reward results (one per user and week); in memory when absent. */
  rewardStore?: RewardStore;
  /** Reward streak, amount and target in force; registry defaults when absent. */
  readRewardSettings?: (userId: string, at: Date, cycleId?: string) => Promise<RewardSettings>;
  /** Reads the user's trial settings (identity `GET /settings`); registry defaults when absent. */
  readTrialSettings?: (userId: string) => Promise<TrialSettings>;
  cycleContractStore?: CycleContractStore;
  /** Evidence files, sealed; in memory when absent. */
  evidenceStore?: EvidenceStore;
  /** Reads a file under the user's consent `evidence`; without it no file is readable. */
  readEvidence?: EvidenceReader;
  /** 32-byte key sealing evidence files; without it evidence is refused, never stored in the clear. */
  evidenceSealKey?: Buffer;
  /** `evidence.max_file_mb` and `evidence.retention_days` (identity `GET /settings`); registry defaults when absent. */
  readEvidenceSettings?: (userId: string) => Promise<EvidenceSettings>;
  /** Time to read the files of one answer, in ms; must stay below the web proxy's request limit. */
  evidenceReadBudgetMs?: number;
  /** Files one answer may carry. */
  evidenceMaxFiles?: number;
  /** Transport guard for the JSON upload body, in bytes; the size limit itself is `evidence.max_file_mb`. */
  evidenceBodyLimitBytes?: number;
  /** How long a large upload waits for the one before it, in ms. */
  evidenceUploadWaitMs?: number;
  /**
   * The user's week: `calendar.time_zone` and `calendar.week_start_day` (identity `GET /settings`),
   * with the latest zone switch-over (identity `GET /settings/time-zone-switch`).
   * Fault deadlines and the week of `week.closed` follow it; without it weeks are UTC (tests only).
   */
  readWeekCalendar?: (userId: string) => Promise<WeekCalendar>;
  /** `budget.cycle_weeks` and `calendar.time_zone` of the user; registry defaults when absent. */
  readCycleSettings?: (userId: string) => Promise<{ cycleWeeks: number; timeZone: string }>;
  /** Length of the budget cycle being signed; undefined when budget does not hold it. */
  readSignedCycleWeeks?: (userId: string, cycleId: string) => Promise<number | undefined>;
};

declare module "fastify" {
  interface FastifyInstance {
    /** The trial job; the caller (scheduler or test clock) passes `now`. */
    runTrialJob?: (now: Date) => Promise<void>;
    /**
     * The fault job: times out silent faults, finalises faults past their deadline, reviews the
     * evidence of faults under review, then issues
     * the penalty and the reward of every week whose faults are all final.
     */
    runFaultJob?: (now: Date) => Promise<void>;
    /** Deletes evidence files past `evidence.retention_days`; the caller passes `now`. */
    runEvidencePurge?: (now: Date) => Promise<number>;
  }
}

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: RulesDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });

  const contractStore = deps.contractStore ?? new InMemoryContractStore();
  const cycleStore = deps.cycleContractStore ?? new InMemoryCycleContractStore();
  const gate = deps.signingGate;
  const contracts = createContractService({
    store: contractStore,
    gate: gate && {
      // An opened cycle was approved by budget, so there is no draft plan left to check.
      begin: async (userId, cycleId) =>
        (await cycleStore.history(userId)).some((c) => c.cycleId === cycleId)
          ? undefined
          : gate.begin(userId, cycleId),
      end: (userId, cycleId, contract) => gate.end(userId, cycleId, contract),
    },
    onGateError: (err) =>
      app.log.warn(
        { err: err instanceof Error ? err.message : "unknown" },
        "signature not reported to budget; contract.signed carries it",
      ),
    publish: deps.publish,
    now: deps.now ?? (() => new Date()),
    buildSummary: async (userId, cycleId) => {
      const settings = (await deps.readContractSettings?.(userId, cycleId)) ?? {
        thresholds: SETTINGS["fault.thresholds"].default,
        weeklyCapVnd: SETTINGS["penalty.weekly_cap_vnd"].default,
        unlock: SETTINGS["contract.penalty_savings_unlock"].default,
      };
      // Only the default condition needs budget; a chosen date or goal stands on its own.
      const defaultUnlock =
        typeof settings.unlock === "string"
          ? await deps.readDefaultSavingsUnlock?.(userId)
          : undefined;
      return buildContractSummary({ settings, defaultUnlock });
    },
    buildTerms: async (userId, cycleId) => {
      const now = (deps.now ?? (() => new Date()))();
      const penalty =
        (await deps.readPenaltySettings?.(userId, cycleId)) ?? DEFAULT_PENALTY_SETTINGS;
      const reward =
        (await deps.readRewardSettings?.(userId, now, cycleId)) ?? DEFAULT_REWARD_SETTINGS;
      // The length of the cycle being signed; the setting only shapes cycles drafted later.
      // Signing does not depend on this read: without it the setting stands in.
      const drafted = await deps.readSignedCycleWeeks?.(userId, cycleId).catch((err: unknown) => {
        app.log.warn(
          { err: err instanceof Error ? err.message : "unknown" },
          "cycle length unavailable at signing; the setting is recorded",
        );
        return undefined;
      });
      const cycleWeeks =
        drafted ??
        (await deps.readCycleSettings?.(userId))?.cycleWeeks ??
        SETTINGS["budget.cycle_weeks"].default;
      return {
        cycleWeeks,
        needMode: penalty.needMode,
        overspendPercent: penalty.overspendPercent,
        wantDeductionOrder: penalty.wantDeductionOrder ?? [],
        withdrawalExtraPercent:
          penalty.withdrawalExtraPercent ?? SETTINGS["penalty.withdrawal_extra_percent"].default,
        cleanStreakDays: reward.cleanStreakDays,
        unlockAmountVnd: reward.unlockAmountVnd,
      };
    },
    onPublishError: (err) =>
      app.log.error(
        { err: err instanceof Error ? err.message : "unknown" },
        "contract.signed publish failed; it will be retried",
      ),
  });

  const cycleContracts = createCycleContractService({
    store: cycleStore,
    contracts: contractStore,
    readSettings:
      deps.readCycleSettings ??
      (() => ({
        cycleWeeks: SETTINGS["budget.cycle_weeks"].default,
        timeZone: SETTINGS["calendar.time_zone"].default,
      })),
  });

  const trialStore = deps.trialStore ?? new InMemoryTrialStore();
  // Assigned below; the trial job only runs after the app is built.
  let settlePenalties: (
    userId: string,
    lines: SettlementLine[],
    now: Date,
  ) => Promise<void> = async () => {};
  const trial = createTrialService({
    store: trialStore,
    publish: deps.publish,
    readSettings: deps.readTrialSettings,
    onSettled: (userId, lines, now) => settlePenalties(userId, lines, now),
    onPublishError: (err) =>
      app.log.error(
        { err: err instanceof Error ? err.message : "unknown" },
        "trial event publish failed; it will be retried",
      ),
  });
  app.decorate("runTrialJob", (now: Date) => trial.runJob(now));

  const faultStore = deps.faultStore ?? new InMemoryFaultStore();
  const faults = createFaultService({
    store: faultStore,
    publish: deps.publish,
    readSettings: deps.readFaultSettings,
    askReason: deps.askReason,
    onAskError: (err) =>
      app.log.warn(
        { err: err instanceof Error ? err.message : "unknown" },
        "a fault question was not sent",
      ),
    reasonsConsumedUpTo: deps.reasonsConsumedUpTo,
    waiversConsumedUpTo: deps.waiversConsumedUpTo,
    withdrawalsConsumedUpTo: deps.withdrawalsConsumedUpTo,
    weekCloseOf: deps.readWeekCalendar
      ? async (userId, at) => userWeekOf(at, await deps.readWeekCalendar!(userId)).to
      : undefined,
    weekFirstDayOf: deps.readWeekCalendar
      ? async (userId, at) => userWeekOf(at, await deps.readWeekCalendar!(userId)).firstDay
      : undefined,
    onConsumptionCheckError: (err) =>
      app.log.warn(
        { err: err instanceof Error ? err.message : "unknown" },
        "fault events cannot be checked; faults stay open",
      ),
    onPublishError: (err) =>
      app.log.error(
        { err: err instanceof Error ? err.message : "unknown" },
        "fault event publish failed; it will be retried",
      ),
  });

  const evidence = createEvidenceService({
    faults,
    faultStore,
    store: deps.evidenceStore ?? new InMemoryEvidenceStore(),
    reader: deps.readEvidence,
    sealKey: deps.evidenceSealKey,
    readSettings: deps.readEvidenceSettings,
    readBudgetMs: deps.evidenceReadBudgetMs,
    maxFiles: deps.evidenceMaxFiles,
    readFaultSettings: deps.readFaultSettings,
    eventsConsumedUpTo: deps.reasonsConsumedUpTo,
    onReviewError: (faultId, err) =>
      app.log.warn(
        { faultId, err: err instanceof Error ? err.message : "unknown" },
        "evidence review not finished; it will be retried",
      ),
  });
  app.decorate("runEvidencePurge", (now: Date) => evidence.purge(now));

  const EVIDENCE_BODY_LIMIT = deps.evidenceBodyLimitBytes ?? 48 * 1024 * 1024;
  const uploads = createEvidenceUploads({
    bodyLimit: EVIDENCE_BODY_LIMIT,
    waitMs: deps.evidenceUploadWaitMs,
    // The web shows this one as "try again, nothing was saved".
    busy: { ok: false, error: { code: "rules.evidence_read_timeout" } },
  });
  /** The reason and the evidence files in one action on the fault's card. */
  app.post(
    "/faults/:id/answer",
    {
      bodyLimit: EVIDENCE_BODY_LIMIT,
      // Before the body is read: a sender without a user never takes the upload room.
      onRequest: async (req, reply) => {
        const userId = req.headers["x-user-id"];
        if (typeof userId !== "string" || userId === "") {
          return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
        }
      },
      preParsing: uploads.preParsing,
      onResponse: uploads.onResponse,
    },
    async (req, reply) => {
      const userId = req.headers["x-user-id"] as string;
      // `dataBase64` in the parsed body is the index of the decoded file here.
      const upload = uploads.start(req);
      try {
        const rawBody = req.body as Record<string, unknown> | null;
        const typedBody =
          typeof rawBody === "object" && rawBody !== null && "reasonText" in rawBody
            ? parseTypedAnswerBody(rawBody)
            : undefined;
        const body = typedBody ?? (typedBody === undefined ? parseAnswerBody(req.body) : null);
        if (!body) {
          return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
        }
        const now = (deps.now ?? (() => new Date()))();
        const result = await evidence.submit(
          userId,
          (req.params as { id: string }).id,
          {
            reasonRef: "reasonRef" in body ? body.reasonRef : null,
            ...(typedBody
              ? {
                  typed: {
                    reasonText: typedBody.reasonText,
                    evidenceKind: typedBody.evidenceKind,
                  },
                }
              : {}),
            files: body.files.map((f) => ({
              name: f.name,
              mimeType: f.mimeType,
              bytes: upload.files[Number(f.dataBase64)]!,
            })),
            elapsedMs: upload.elapsedMs,
          },
          now,
        );
        if (!result.ok) {
          const status = result.error === "rules.fault_not_found" ? 404 : 422;
          return reply.code(status).send({ ok: false, error: { code: result.error } });
        }
        return { ok: true, data: { fault: toPublicFault(result.fault) } };
      } finally {
        upload.release();
      }
    },
  );

  const penaltyStore = deps.penaltyStore ?? new InMemoryPenaltyStore();
  const penaltyDebtStore = deps.penaltyDebtStore ?? new InMemoryPenaltyDebtStore();
  const penalties = createPenaltyService({
    store: penaltyStore,
    trialStore,
    contractStore,
    currentContractId: async (userId, now) =>
      (await cycleContracts.status(userId, now))?.contractId ?? null,
    contractIdAt: (userId, at) => cycleContracts.contractIdAt(userId, at),
    firstSignedAt: (userId) => cycleContracts.firstSignedAt(userId),
    signedTermsOfCycle: (userId, cycleId) => cycleContracts.signedTermsOfCycle(userId, cycleId),
    signedTermsAt: (userId, at) => cycleContracts.signedTermsAt(userId, at),
    signedOutsideCyclesAt: (userId, at) => cycleContracts.signedOutsideCyclesAt(userId, at),
    publish: deps.publish,
    readSettings: deps.readPenaltySettings,
    resolveTransferCode: deps.resolveTransferCode,
    debtStore: penaltyDebtStore,
    readWantList: deps.readWantList,
    isPenaltySavingsAccount: deps.isPenaltySavingsAccount,
    onPublishError: (err) =>
      app.log.error(
        { err: err instanceof Error ? err.message : "unknown" },
        "penalty event publish failed; it will be retried",
      ),
  });

  settlePenalties = (userId, lines, now) => penalties.onTrialSettled(userId, lines, now);

  /** Internal entry for the bus bridge: `overspend.detected` becomes an overspend penalty. */
  app.post("/events/overspend-detected", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "overspend.detected") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    try {
      return {
        ok: true,
        data: await penalties.onOverspendDetected(parsed.data as EventEnvelope, now),
      };
    } catch (err) {
      // No retry can make budget know the cycle: the consumer sets the event aside at once.
      if (err instanceof CycleNotFoundError) {
        return reply.code(400).send({ ok: false, error: { code: "rules.cycle_not_found" } });
      }
      throw err;
    }
  });

  /** Internal entry for the bus bridge: a penalty savings withdrawal becomes a flagged penalty. */
  app.post("/events/penalty-savings-withdrawal", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "penalty_savings.withdrawal_detected") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return {
      ok: true,
      data: await penalties.onWithdrawalDetected(parsed.data as EventEnvelope, now),
    };
  });

  /** Internal entry for the bus bridge: `receipt.parsed` may pay a due penalty. */
  app.post("/events/receipt-parsed", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "receipt.parsed") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await penalties.onReceiptParsed(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: `fault.detected` becomes a ledger entry. */
  app.post("/events/fault-detected", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "fault.detected") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await faults.onFaultDetected(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: the end of a signal reported after its fault. */
  app.post("/events/fault-signal-ended", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "fault.signal_ended") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    const result = await faults.onSignalEnded(parsed.data as EventEnvelope, now);
    // The fault is not there yet: the delivery is tried again.
    if (!result.known) {
      return reply.code(409).send({ ok: false, error: { code: "rules.fault_not_found" } });
    }
    return { ok: true, data: { applied: result.applied } };
  });

  /** Internal entry for the bus bridge: the delivery of an urgent message starts the silence limit. */
  app.post("/events/urgent-sent", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "urgent.sent") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    const result = await faults.onUrgentSent(parsed.data as EventEnvelope, now);
    // The fault is not there yet: the delivery is tried again.
    if (!result.known) {
      return reply.code(409).send({ ok: false, error: { code: "rules.fault_not_found" } });
    }
    return { ok: true, data: { applied: result.applied } };
  });

  /** Internal entry for the bus bridge: `routine.late_detected` becomes a ledger entry. */
  app.post("/events/routine-late", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (
      !parsed.success ||
      parsed.data.type !== "routine.late_detected" ||
      !isRoutineFault(parsed.data.payload as EventPayload<"routine.late_detected">)
    ) {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await faults.onRoutineLate(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: `routine.late_withdrawn` takes a routine fault back. */
  app.post("/events/routine-withdrawn", async (req, reply) => {
    const parsed = parseEvent(req.body);
    const p = parsed.success
      ? (parsed.data.payload as EventPayload<"routine.late_withdrawn">)
      : null;
    // `routine_missed` is named by the id of its report, which a withdrawal does not carry.
    if (
      !parsed.success ||
      parsed.data.type !== "routine.late_withdrawn" ||
      !p ||
      p.faultType === "routine_missed" ||
      !isRoutineFault(p)
    ) {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await faults.onRoutineWithdrawn(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: `reason.given` from a monitor ticket scores its fault. */
  app.post("/events/reason-given", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "reason.given") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await faults.onReasonGiven(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: `incident.*` waives overlapping faults. */
  app.post("/events/incident", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (
      !parsed.success ||
      !["incident.declared", "incident.ended", "incident.cancelled"].includes(parsed.data.type)
    ) {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await faults.onIncidentEvent(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: `special_mode.started` waives the faults of its window. */
  app.post("/events/special-mode", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "special_mode.started") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    const event = parsed.data as EventEnvelope;
    const data = await faults.onSpecialModeStarted(event, now);
    // After the faults: the period is stored by then, so a week judged from now on sees it.
    const period = event.payload as EventPayload<"special_mode.started">;
    await rewards.onSpecialPeriod(
      event.userId,
      { id: period.periodId, from: period.from, to: period.to },
      event.id,
      now,
    );
    return { ok: true, data };
  });

  const readTimeZone = deps.readWeekCalendar
    ? (userId: string) => deps.readWeekCalendar!(userId)
    : undefined;
  const weeklyStore = deps.weeklyPenaltyStore ?? new InMemoryWeeklyPenaltyStore();
  const weeklyPenalties = createWeeklyPenaltyService({
    faultStore,
    weeklyStore,
    penalties,
    readSignedTerms: (userId, week) => cycleContracts.signedPenaltyTerms(userId, week),
    readSettings: deps.readWeeklyPenaltySettings,
    readTimeZone: readTimeZone,
    faultsDrained: deps.reasonsConsumedUpTo,
  });

  /** Internal entry for the bus bridge: `week.closed` issues the week's monitoring penalty. */
  app.post("/events/week-closed", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "week.closed") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return {
      ok: true,
      data: await weeklyPenalties.onWeekClosed(parsed.data as EventEnvelope, now),
    };
  });

  const rewardStore = deps.rewardStore ?? new InMemoryRewardStore();
  const rewards = createRewardService({
    faultStore,
    store: rewardStore,
    readSettings: deps.readRewardSettings,
    signedTermsOfWeek: (userId, week) => cycleContracts.signedTermsOfWeek(userId, week),
    readTimeZone,
    faultsDrained: deps.reasonsConsumedUpTo,
    publish: deps.publish,
    onPublishError: (err) =>
      app.log.error(
        { err: err instanceof Error ? err.message : "unknown" },
        "reward event publish failed; it will be retried",
      ),
  });

  app.decorate("runFaultJob", async (now: Date) => {
    await faults.runJob(now);
    // Before the weeks: a week is computed only once all its faults are final.
    await evidence.reviewPending(now);
    await weeklyPenalties.runDeferred(now);
    await rewards.runDeferred(now);
  });

  /** Internal entry for the bus bridge: `week.closed` unlocks the clean-week reward. */
  app.post("/events/week-closed-reward", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "week.closed") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await rewards.onWeekClosed(parsed.data as EventEnvelope, now) };
  });

  /** Internal entry for the bus bridge: `contract.signed` starts the user's trial. */
  app.post("/events/contract-signed", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "contract.signed") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await trial.onContractSigned(parsed.data as EventEnvelope, now) };
  });

  // Internal: turning the trial off ends it at once (the account-closing flow passes the reason).
  app.post("/trial/turn-off", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const reason = (req.body as { reason?: unknown } | null)?.reason ?? "turned_off";
    if (reason !== "turned_off" && reason !== "account_closing") {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: await trial.endEarly(userId, reason, now) };
  });

  // The gateway has verified the session and forwards the user id (see decisions.md).
  app.get("/penalties", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    // A retracted penalty is not due: it stays in the ledger and its audit trail only.
    const list = (await penaltyStore.list(userId)).filter((p) => !p.retractedAt);
    const suspendedTotalVnd = list
      .filter((p) => p.status === "suspended")
      .reduce((sum, p) => sum + p.amountVnd, 0);
    // Internal bookkeeping fields (such as the source key) are not part of the contract.
    const penalties = list.map((p) => ({
      id: p.id,
      source: p.source,
      amountVnd: p.amountVnd,
      status: p.status,
      dueDate: p.dueDate,
      transferCode: p.transferCode,
      paymentTransactionId: p.paymentTransactionId ?? null,
      auditRefs: [...p.auditRefs],
      contractId: p.contractId ?? null,
      weekFirstDay: p.weekFirstDay ?? null,
    }));
    return { ok: true, data: { penalties, suspendedTotalVnd } };
  });

  // The calculator of the budget sheet: a hypothetical week under the terms of one cycle.
  app.get("/penalties/preview", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const query = req.query as { points?: unknown; cycle?: unknown };
    const cycle = RuleTermsCycleSchema.safeParse(query.cycle ?? "current");
    const points =
      typeof query.points === "string" && /^\d+$/.test(query.points) ? Number(query.points) : NaN;
    if (!cycle.success || !Number.isSafeInteger(points)) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    const unavailable = () =>
      reply.code(503).send({ ok: false, error: { code: "rules.terms_unavailable" } });
    if (!deps.readRuleTerms) return unavailable();
    let terms: RuleTerms | null;
    try {
      terms = await deps.readRuleTerms(userId, cycle.data);
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "rule terms unavailable");
      return unavailable();
    }
    if (!terms) {
      return reply.code(404).send({ ok: false, error: { code: "rules.no_next_draft" } });
    }
    return { ok: true, data: previewPenalty(points, terms) };
  });

  // One row per closed week with its final result, newest first, and the paid total of the
  // penalty savings fund (ADR 0108). Everything is read from stored facts; the web adds nothing.
  app.get("/penalties/weeks", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const [records, entries, audits, debts, faultList] = await Promise.all([
      weeklyStore.list(userId),
      penaltyStore.list(userId),
      penaltyStore.audit(userId),
      penaltyDebtStore.list(userId),
      faultStore.list(userId),
    ]);
    const ids = [...new Set(debts.flatMap((d) => d.deductions.map((x) => x.categoryId)))];
    const categoryNames =
      ids.length > 0 && deps.readCategoryNames
        ? await deps.readCategoryNames(userId, ids).catch(() => ({}))
        : {};
    const weeks = buildWeeklyPenaltyRows({
      records,
      penalties: entries,
      audits,
      debts,
      faults: faultList,
      categoryNames,
    });
    const paidTotalVnd = entries
      .filter((p) => p.status === "paid")
      .reduce((sum, p) => sum + p.amountVnd, 0);
    return { ok: true, data: { weeks, paidTotalVnd } };
  });

  // Internal read for `budget` (history, ADR 0098): the stored result of each computed week,
  // newest first. Only the facts the history shows; the inputs of the computation stay here.
  app.get("/weekly-penalties", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const list = await weeklyStore.list(userId);
    const weeks = [...list]
      .sort((a, b) => b.firstDay.localeCompare(a.firstDay))
      .map((w) => ({
        weekId: w.weekId,
        firstDay: w.firstDay,
        points: w.points,
        issuedVnd: w.issuedVnd,
      }));
    return { ok: true, data: { weeks } };
  });

  const FAULTS_DEFAULT_PAGE = 50;
  const FAULTS_MAX_PAGE = 100;
  const CURSOR_PATTERN = /^[0-9TZ:.-]+\|[0-9a-f-]{36}$/i;
  const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

  /** A week is seven local days; UTC Monday weeks when the user's calendar cannot be read. */
  async function weekAround(userId: string, now: Date) {
    if (!deps.readWeekCalendar) {
      const to = defaultWeekClose(now);
      const from = new Date(to.getTime() - 7 * 24 * 3_600_000);
      const prior = new Date(from.getTime() - 7 * 24 * 3_600_000);
      return {
        from,
        to,
        firstDay: from.toISOString().slice(0, 10),
        priorFirstDay: prior.toISOString().slice(0, 10),
        today: now.toISOString().slice(0, 10),
      };
    }
    const calendar = await deps.readWeekCalendar(userId);
    const { from, to, firstDay } = userWeekOf(now, calendar);
    return {
      from,
      to,
      firstDay,
      priorFirstDay: userWeekOf(new Date(from.getTime() - 1), calendar).firstDay,
      today: localDay(now, calendar.timeZone),
    };
  }

  // The evidence catalogue: static, built from the same table the review uses.
  app.get("/faults/evidence-catalogue", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    return { ok: true, data: { rows: buildEvidenceCatalogue() } };
  });

  // The clean streak and the unlocked rewards, computed by code from the stored weeks and faults.
  app.get("/rewards", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    const week = await weekAround(userId, now);
    const records = await rewardStore.list(userId);
    const settings = withSignedReward(
      (await deps.readRewardSettings?.(userId, now)) ?? DEFAULT_REWARD_SETTINGS,
      await cycleContracts.signedTermsOfWeek(userId, { firstDay: week.firstDay, end: week.to }),
    );
    const countingFaultTimes = (await faultStore.list(userId))
      // A fault not yet final still carries its points, so it breaks the running streak.
      .filter((f) => (f.status !== "final" || countsTowardWeek(f)) && f.points > 0)
      .map((f) => new Date(f.occurredAt))
      .filter((t) => t >= week.from && t < week.to);
    const progress = computeRewardProgress({
      records,
      runningFirstDay: week.firstDay,
      priorFirstDay: week.priorFirstDay,
      weekStart: week.from,
      now,
      countingFaultTimes,
      runningWeekNeutral:
        overlappingSpecialPeriods(week.from, week.to, await faultStore.listSpecialPeriods(userId))
          .length > 0,
      settings,
    });
    return { ok: true, data: { ...progress, unlocked: listUnlockedRewards(records) } };
  });

  // Counts over every fault of the user and the running week's figures. Computed by code from
  // the ledger; the web never adds points.
  app.get("/faults/summary", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    const all = await faultStore.list(userId);
    const counts = { pending_reason: 0, recorded: 0, under_review: 0, final: 0 };
    for (const f of all) counts[f.status] += 1;
    const week = await weekAround(userId, now);
    const inWeek = all.filter((f) => {
      const at = new Date(f.occurredAt).getTime();
      return at >= week.from.getTime() && at < week.to.getTime();
    });
    const weekCountedPoints = inWeek.reduce(
      (sum, f) => sum + (countsTowardWeekPoints(f) ? f.points : 0),
      0,
    );
    const weekUnderReviewCount = inWeek.filter((f) => f.status === "under_review").length;

    const penalty =
      (await cycleContracts.signedPenaltyTerms(userId, {
        firstDay: week.firstDay,
        end: week.to,
      })) ??
      (await deps.readWeeklyPenaltySettings?.(userId, now)) ??
      DEFAULT_WEEKLY_PENALTY_SETTINGS;
    const thresholds = penalty.thresholds.filter(
      (t) => Number.isInteger(t.points) && t.points >= 0,
    );
    const reached = thresholds
      .filter((t) => t.points <= weekCountedPoints && t.points > 0)
      .sort((a, b) => b.points - a.points)[0];
    const scaleMax = thresholds.reduce((m, t) => Math.max(m, t.points), 0);

    const previous = await rewardStore.previous(userId, week.firstDay);
    const cleanWeekStreak =
      previous?.firstDay === week.priorFirstDay ? carriedCleanWeeks(previous) : 0;

    const quota = ((await deps.readFaultSettings?.(userId, now)) ?? DEFAULT_FAULT_SETTINGS)
      .quotaPerWeek;
    const reasonQuotaLeft = {} as Record<FaultType, number>;
    for (const type of FaultTypeSchema.options) {
      const used = await faultStore.countHonest(
        userId,
        type,
        new Date(now.getTime() - 7 * 24 * 3_600_000),
        now,
      );
      reasonQuotaLeft[type] = Math.max(0, quota - used);
    }
    return {
      ok: true,
      data: {
        counts,
        total: all.length,
        weekFirstDay: week.firstDay,
        today: week.today,
        weekCountedPoints,
        weekUnderReviewCount,
        tierReached: reached ? { points: reached.points, amountVnd: reached.amountVnd } : null,
        scaleMax,
        cleanWeekStreak,
        reasonQuotaLeft,
      },
    };
  });

  // Newest first, keyset-paginated; `nextCursor` is opaque and null on the last page.
  // Optional filters: `status`, and `week` (the first local day of a week).
  app.get("/faults", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const query = req.query as {
      limit?: string;
      cursor?: string;
      sessionId?: string;
      status?: string;
      week?: string;
    };
    let limit = FAULTS_DEFAULT_PAGE;
    if (query.limit !== undefined) {
      if (!/^\d+$/.test(query.limit) || Number(query.limit) < 1) {
        return reply.code(400).send({ ok: false, error: { code: "invalid_limit" } });
      }
      limit = Math.min(Number(query.limit), FAULTS_MAX_PAGE);
    }
    let after: string | null = null;
    if (query.cursor !== undefined && query.cursor !== "") {
      after = Buffer.from(query.cursor, "base64url").toString("utf8");
      if (!CURSOR_PATTERN.test(after)) {
        return reply.code(400).send({ ok: false, error: { code: "invalid_cursor" } });
      }
    }
    const status = query.status === undefined || query.status === "" ? undefined : query.status;
    if (status !== undefined && !FaultStatusSchema.safeParse(status).success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_status" } });
    }
    const week = query.week === undefined || query.week === "" ? undefined : query.week;
    if (week !== undefined && (!DAY_PATTERN.test(week) || Number.isNaN(Date.parse(week)))) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_week" } });
    }
    let window: { from: Date; to: Date } | undefined;
    if (week !== undefined) {
      window = deps.readWeekCalendar
        ? userWeekWindow(week, await deps.readWeekCalendar(userId))
        : weekWindow(week);
    }
    const sessionId = query.sessionId;
    const filtered = status !== undefined || window !== undefined;
    if ((sessionId !== undefined && sessionId !== "") || filtered) {
      // A session or a filtered view is small: walk the pages and keep the matching ones.
      const matching: FaultLedgerEntry[] = [];
      let cursor = after;
      for (;;) {
        const page = await faultStore.listPage(userId, FAULTS_MAX_PAGE, cursor);
        for (const item of page.items) {
          const at = new Date(item.occurredAt).getTime();
          if (sessionId !== undefined && sessionId !== "" && item.sessionId !== sessionId) continue;
          if (status !== undefined && item.status !== status) continue;
          if (window && (at < window.from.getTime() || at >= window.to.getTime())) continue;
          matching.push(item);
        }
        if (page.next === null) break;
        cursor = page.next;
      }
      if (sessionId !== undefined && sessionId !== "") {
        return { ok: true, data: { faults: matching.map(toPublicFault), nextCursor: null } };
      }
      const shown = matching.slice(0, limit);
      const last = shown[shown.length - 1];
      const nextCursor =
        last !== undefined && matching.length > limit
          ? Buffer.from(faultPageKey(last)).toString("base64url")
          : null;
      return { ok: true, data: { faults: shown.map(toPublicFault), nextCursor } };
    }
    const page = await faultStore.listPage(userId, limit, after);
    const faults = page.items.map(toPublicFault);
    const nextCursor = page.next === null ? null : Buffer.from(page.next).toString("base64url");
    return { ok: true, data: { faults, nextCursor } };
  });

  /** Internal entry for the bus bridge: `cycle.opened` requires a new signed contract. */
  app.post("/events/cycle-opened", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "cycle.opened") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const payload = parsed.data.payload as EventPayload<"cycle.opened">;
    const { cycleId, firstDay } = payload;
    await cycleContracts.onCycleOpened(parsed.data.userId, { cycleId, firstDay });
    // A failure redelivers the event; both steps are safe to repeat.
    await deps.applyPendingTerms?.(parsed.data.userId, cycleId);
    return { ok: true, data: { cycleId } };
  });

  app.get("/contracts/status", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const now = (deps.now ?? (() => new Date()))();
    return { ok: true, data: (await cycleContracts.status(userId, now)) ?? null };
  });

  /** Internal entry for the bus bridge: `cycle.closed` releases the signed settings. */
  app.post("/events/cycle-closed", async (req, reply) => {
    const parsed = parseEvent(req.body);
    if (!parsed.success || parsed.data.type !== "cycle.closed") {
      return reply.code(400).send({ ok: false, error: { code: "rules.invalid_event" } });
    }
    const { cycleId } = parsed.data.payload as EventPayload<"cycle.closed">;
    await cycleContracts.onCycleClosed(parsed.data.userId, cycleId);
    return { ok: true, data: { cycleId } };
  });

  // Internal (not behind the gateway): identity asks before it saves a signed setting.
  app.get("/internal/signed-cycle-lock", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    return { ok: true, data: { locked: await cycleContracts.signedRulesLocked(userId) } };
  });

  // Internal (not behind the gateway): what a signed cycle is computed with (ADR 0127).
  app.get("/internal/signed-terms", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const { cycleId } = req.query as { cycleId?: string };
    const contract = cycleId ? await contractStore.findSigned(userId, cycleId) : undefined;
    if (!contract || isPlaceholderSummary(contract.summary)) return { ok: true, data: null };
    const { thresholds, weeklyCapVnd, penaltySavingsUnlock } = contract.summary;
    const terms = (await contractStore.findTerms(userId, contract.cycleId)) ?? null;
    return { ok: true, data: { thresholds, weeklyCapVnd, penaltySavingsUnlock, terms } };
  });

  app.post("/contracts/sign", async (req, reply) => {
    const userId = req.headers["x-user-id"];
    if (typeof userId !== "string" || userId === "") {
      return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
    }
    const body = SignContractRequestSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
    }
    let signed: Awaited<ReturnType<typeof contracts.sign>>;
    try {
      signed = await contracts.sign(userId, body.data.cycleId);
    } catch (err) {
      if (!(err instanceof SigningRefusedError)) throw err;
      const { status, ...error } = err.refusal;
      return reply.code(status).send({ ok: false, error });
    }
    const { contract } = signed;
    // The signature stands without this; `cycle.opened` or a repeated sign applies it again.
    await deps.applyPendingTerms?.(userId, body.data.cycleId).catch((err: unknown) => {
      app.log.warn(
        { err: err instanceof Error ? err.message : "unknown" },
        "pending terms not applied",
      );
    });
    return { ok: true, data: { contract } };
  });
  return app;
}
