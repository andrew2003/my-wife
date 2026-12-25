/**
 * Route-contract test (MW-258, issue #656, ADR 0041).
 *
 * Every route the web calls is listed in docs/web-data-map.md. For each one this test proves:
 *  1. the gateway forwards the path to the service that owns it,
 *  2. that service registers the route (its source is scanned for `app.<method>("<path>")`),
 *  3. when the contract has a response schema for it, a response passed through the gateway
 *     validates against that schema.
 * A route that fails (1) or (2) must be in KNOWN_GAPS with the backend gap that will add it.
 * A gap that starts to exist fails the test, so the table can only shrink.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@my-wife/config";
import {
  AccountUnconfirmedDetailsSchema,
  ActionItemsResponseSchema,
  DeleteMemoryResponseSchema,
  ListMemoriesResponseSchema,
  UpdateMemoryRequestSchema,
  AddAllowlistEntryRequestSchema,
  AddAllowlistEntryResponseSchema,
  ListAllowlistResponseSchema,
  RemoveAllowlistEntryResponseSchema,
  UpdateMemoryResponseSchema,
  ActiveSessionResponseSchema,
  GetSessionResponseSchema,
  GiveReasonResponseSchema,
  HeartbeatResponseSchema,
  MonitorBreakResponseSchema,
  MonitorEndSessionResponseSchema,
  SessionSummaryResponseSchema,
  MonitorStartSessionResponseSchema,
  StartSessionRequestSchema,
  StartSessionResponseSchema,
  StopSessionRequestSchema,
  StopSessionResponseSchema,
  RuleTermsResponseSchema,
  SendTestMessageResponseSchema,
  UpdateRuleTermRequestSchema,
  AppleConnectRequestSchema,
  AppleConnectResponseSchema,
  BankAccountListResponseSchema,
  BudgetFundingResponseSchema,
  BankAccountResponseSchema,
  CreateBankAccountRequestSchema,
  DeleteBankAccountResponseSchema,
  UpdateBankAccountRequestSchema,
  AnswerUnknownExpenseRequestSchema,
  AnswerUnknownExpenseResponseSchema,
  BankSenderMapResponseSchema,
  BudgetHistoryCyclesResponseSchema,
  BudgetHistoryExportResponseSchema,
  BudgetHistoryWeeksResponseSchema,
  BudgetOverviewResponseSchema,
  BudgetSheetCellEditResponseSchema,
  BudgetSheetResponseSchema,
  CategoryCorrectionRequestSchema,
  CategoryCorrectionResponseSchema,
  CategoryWriteRequestSchema,
  CategoryWriteResponseSchema,
  CycleWriteRequestSchema,
  CycleWriteResponseSchema,
  OverLimitResponseSchema,
  ReceiptViewResponseSchema,
  AnswerBalanceGapRequestSchema,
  AnswerBalanceGapResponseSchema,
  ConfirmTemplateResponseSchema,
  ConfirmTemplateRequestSchema,
  PenaltyPreviewResponseSchema,
  PlanChecksResponseSchema,
  NextCycleDraftResponseSchema,
  ConsentGrantResponseSchema,
  ConsentListResponseSchema,
  ConsentRequestSchema,
  ConsentRevokeResponseSchema,
  ConfirmChannelRequestSchema,
  ConfirmChannelResponseSchema,
  ConnectDiscordBotRequestSchema,
  ConnectDiscordBotResponseSchema,
  CommandSuggestResponseSchema,
  ConnectTelegramBotRequestSchema,
  ConnectTelegramBotResponseSchema,
  DiscordChannelStatusResponseSchema,
  TelegramChannelStatusResponseSchema,
  CustomCommandMutationResponseSchema,
  CreateDebtRequestSchema,
  DebtListResponseSchema,
  DebtResponseSchema,
  GetSettingsResponseSchema,
  AnswerQuestionResponseSchema,
  ChatMessageRequestSchema,
  ChatMessageResponseSchema,
  InboxResponseSchema,
  ListCustomCommandsResponseSchema,
  EvidenceCatalogueResponseSchema,
  RewardsResponseSchema,
  WeeklyPenaltiesResponseSchema,
  ContractStatusResponseSchema,
  FaultSummaryResponseSchema,
  ListFaultsResponseSchema,
  AnswerFaultRequestSchema,
  AnswerFaultResponseSchema,
  AnswerFaultErrorCodeSchema,
  ListSystemCommandsResponseSchema,
  ListPenaltiesResponseSchema,
  OpenReasonTicketResponseSchema,
  RemarkRequestSchema,
  RemarkResponseSchema,
  SaveKeyRequestSchema,
  SaveKeyResponseSchema,
  ListKeysResponseSchema,
  ListModelsResponseSchema,
  TestKeyResponseSchema,
  SaveTimetableRowRequestSchema,
  SaveTimetableRowResponseSchema,
  TimetableRowResponseSchema,
  TimetableRowsResponseSchema,
  SessionResponseSchema,
  LastSheetExportResponseSchema,
  SheetExportResponseSchema,
  SheetPeriodExportsResponseSchema,
  StartLinkRequestSchema,
  StartLinkResponseSchema,
  CalendarStatusResponseSchema,
  CalendarReconciliationResponseSchema,
  DisconnectCalendarResponseSchema,
  SyncCalendarNowRequestSchema,
  SyncCalendarNowResponseSchema,
  CurrentWeekResponseSchema,
  CancelRoutineLevelChangeResponseSchema,
  CreateRoutineRequestSchema,
  CreateRoutineResponseSchema,
  UpdateRoutineRequestSchema,
  UpdateRoutineResponseSchema,
  DeleteRoutineResponseSchema,
  ChangeRoutineLevelRequestSchema,
  ChangeRoutineLevelResponseSchema,
  ListRoutinesResponseSchema,
  RecordRoutineCheckinRequestSchema,
  RecordRoutineCheckinResponseSchema,
  WakeTodayResponseSchema,
  CompleteTaskRequestSchema,
  CompleteTaskResponseSchema,
  CompleteOnboardingStepRequestSchema,
  CompleteOnboardingStepResponseSchema,
  SetupAnswersRequestSchema,
  SetupAnswersResponseSchema,
  SetupProgressResponseSchema,
  UpdateLocaleRequestSchema,
  UpdateLocaleResponseSchema,
  StartTaskRequestSchema,
  StartTaskResponseSchema,
  DayOffRequestSchema,
  FinishSetupResponseSchema,
  SignContractRequestSchema,
  SignContractResponseSchema,
  DeleteTimetableRowResponseSchema,
  DayTimetableResponseSchema,
  DaysOffResponseSchema,
  DaysResponseSchema,
  FinishEarlyResponseSchema,
  GetTaskResponseSchema,
  LeaveResponseSchema,
  PauseSessionResponseSchema,
  ResumeSessionResponseSchema,
  WeeklyReviewResponseSchema,
  SyncStatusResponseSchema,
  UpdateSettingRequestSchema,
  UpdateSettingResponseSchema,
  PushPublicKeyResponseSchema,
  BudgetSheetAccountsResponseSchema,
  UnsubscribeSchema,
  PushSubscriptionRequestSchema,
  PushSubscriptionResponseSchema,
  BankMailSettingListResponseSchema,
  BankMailSettingResponseSchema,
  SaveBankMailSettingRequestSchema,
  ForwardingAddressResponseSchema,
  ForwardingPendingResponseSchema,
} from "@my-wife/contracts";
import { createApp } from "../src/index";

type Schema = { safeParse(value: unknown): { success: boolean; error?: { message: string } } };

type Service =
  | "gateway"
  | "identity"
  | "budget"
  | "schedule"
  | "rules"
  | "ai"
  | "notify"
  | "ingest"
  | "monitor"
  | "sync";
type Method = "GET" | "POST" | "PUT" | "DELETE";

type WebRoute = {
  method: Method;
  /** Path as the web calls it, with `:param` segments. */
  path: string;
  /** Service that must serve it. */
  owner: Service;
  /** Contract response schema, when one exists. */
  schema?: Schema;
  /** Valid `data` payload for the schema; sent by the stub upstream. */
  fixture?: unknown;
  /**
   * Contract request body; it must reach the owning service unchanged and validate. `also` holds
   * the other bodies the web sends to the same route.
   */
  request?: { schema: Schema; body: object; also?: object[] };
  /** Contract refusals: status and `error` body the service answers with. */
  errors?: { status: number; error: object; details?: Schema }[];
  /** The service answers 204 without a body, so there is no response schema. */
  noContent?: true;
  /** The gateway lets only an admin with a fresh session through. */
  admin?: true;
};

const user = {
  id: "u1",
  email: "a@example.com",
  role: "user",
  state: "active",
  locale: "vi",
  lastSeenAt: null,
};
const sessionData = { user, expiresAt: "2026-02-01T00:00:00.000Z" };

const task = {
  id: "t1",
  title: "Write report",
  day: "2026-11-28",
  window: { start: "09:00", end: "10:00" },
  estimatedMinutes: 60,
  energyLevel: null,
  definitionOfDone: null,
  monitoringProfile: "none",
  kind: "desk",
  state: "planned",
  carriedCount: 0,
  parentRecurrenceId: null,
};
const dayBlock = {
  id: "row1",
  start: "09:00",
  end: "10:00",
  name: "Write report",
  type: "task",
  displayType: "work",
  monitored: false,
  repeatDays: [],
  locked: false,
  pendingChange: null,
  occurrence: {
    id: "t1",
    state: "upcoming",
    startsAt: "2026-11-28T02:00:00.000Z",
    endsAt: "2026-11-28T03:00:00.000Z",
    minutesLate: null,
    routine: null,
  },
};
const rowInput = {
  start: "09:00",
  end: "10:00",
  name: "Write report",
  type: "task",
  monitored: true,
  repeatDays: ["saturday"],
};
const pendingChange = {
  start: "09:00",
  end: "10:00",
  monitored: false,
  repeatDays: ["saturday"],
  effectiveFrom: "2026-11-29T17:00:00.000Z",
  effectiveDate: "2026-11-30",
};
const timetableRow = {
  id: "row1",
  ...rowInput,
  displayType: "work",
  locked: true,
  pendingChange,
};
const rowErrors = [
  {
    status: 422,
    error: {
      code: "schedule.row_invalid",
      details: [
        { code: "required", field: "name" },
        { code: "end_before_start", field: "end" },
        { code: "overlap", field: "start", day: "saturday", otherRowId: "row2" },
      ],
    },
  },
];
const dayOffPast = [{ status: 422, error: { code: "schedule.day_off_past" } }];
const dates = { dates: ["2026-11-30"] };
const reviewDay = (day: string) => ({ day, planned: 1, completed: 1 });
const review = {
  weekId: "w1",
  firstDay: "2026-11-23",
  open: true,
  tasks: {
    planned: 7,
    completed: 7,
    carried: 0,
    open: 0,
    completedTasks: [{ id: "t1", title: "Write report", day: "2026-11-23" }],
    perDay: [23, 24, 25, 26, 27, 28, 29].map((d) => reviewDay(`2026-11-${d}`)),
  },
  late: { count: 0 },
  focus: { minutes: 0 },
  estimates: { measured: 0, overran: 0, estimatedMinutes: 0, actualMinutes: 0 },
  suggestions: [],
  faults: { totalPoints: 0, scaleMax: 10, cleanWeekStreak: 0, items: [] },
  spending: { spentVnd: 0, overspentExcessVnd: 0, overspent: [] },
  notes: { wentWell: [], watchOut: [] },
};

const sheetExport = {
  kind: "timetable",
  url: "https://docs.google.com/spreadsheets/d/s1",
  exportedAt: "2026-12-16T03:00:00.000Z",
};

const sheetPeriodExport = {
  mode: "cycle",
  cycleId: "c1",
  weekIndex: null,
  url: "https://docs.google.com/spreadsheets/d/p1",
  exportedAt: "2026-12-16T03:00:00.000Z",
};

/** Refusals of `POST /tasks/start` and `POST /tasks/complete`. */
const taskErrors = [
  { status: 404, error: { code: "schedule.task_not_in_plan" } },
  { status: 409, error: { code: "schedule.task_invalid_state" } },
];

/** A full fault entry, as `GET /faults` and the answer route return it. */
const faultEntry = {
  id: "44444444-4444-4444-8444-444444444444",
  type: "camera_off",
  occurredAt: "2026-12-15T02:00:00.000Z",
  signalRef: "session-1:camera_off",
  reasonRef: "55555555-5555-4555-8555-555555555555",
  weightSnapshot: 2,
  points: 2,
  status: "under_review",
  outcome: null,
  faultDeadline: "2026-12-17T02:00:00.000Z",
  waiver: null,
  systemCause: null,
  sessionId: "66666666-6666-4666-8666-666666666666",
  block: null,
  weekFirstDay: "2026-12-14",
  reasonText: "The camera cover was stuck",
  evidenceKind: "device_error",
  evidenceCount: 1,
  silentPoints: 2,
};

/** Refusals of `POST /faults/:id/answer`: 404 for an unknown fault, 422 for the others. */
const answerFaultErrors = AnswerFaultErrorCodeSchema.options.map((code) => ({
  status: code === "rules.fault_not_found" ? 404 : 422,
  error: { code },
}));

const debtData = (kind: "receivable" | "payable", state: string, settledVnd: number) => ({
  id: "d1",
  kind,
  person: "Minh",
  amountVnd: 500000,
  settledVnd,
  dueAt: null,
  state,
  fundingCategoryId: null,
});

const r = (
  method: Method,
  path: string,
  owner: Service,
  schema?: Schema,
  fixture?: unknown,
): WebRoute => ({ method, path, owner, schema, fixture });

const calendarReconciliation = {
  at: "2026-12-16T03:00:00.000Z",
  week: { firstDay: "2026-12-14", lastDay: "2026-12-20" },
  web: { blocks: 26, routines: 21, reminders: null },
  providers: {},
  inSync: true,
};

const SHEET_CYCLE = {
  id: "c1",
  state: "running",
  firstDay: "2026-11-16",
  lastDay: "2026-12-13",
  weeks: 4,
  weekIndex: 2,
  totalVnd: 10_000_000,
  weekSplit: "even",
  weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
};
const SHEET_ROW = {
  entityId: "cat-1",
  cells: [
    { field: "name", value: "Food", editable: true },
    { field: "shortCode", value: "AU", editable: false },
    { field: "priority", value: "need", editable: false },
    { field: "kind", value: "variable", editable: false },
    { field: "cycleLimitVnd", value: 3_000_000, editable: true },
    { field: "bankAccountId", value: "acc-1", editable: false },
    { field: "account", value: "Spending account", editable: false },
  ],
};
const HISTORY_CATEGORY = {
  categoryId: "cat-1",
  name: "Food",
  priority: "need",
  limitVnd: 800_000,
  spentVnd: 760_000,
};
const HISTORY_TRANSACTION = {
  id: "t1",
  occurredAt: "2026-11-11T05:00:00.000Z",
  amountVnd: 760_000,
  direction: "out",
  memo: "Groceries",
  categoryId: "cat-1",
};
const HISTORY_WEEK = {
  cycleId: "c1",
  cycleSequence: 3,
  weekIndex: 4,
  firstDay: "2026-11-09",
  plannedVnd: 2_500_000,
  spentVnd: 2_380_000,
  overLimitVnd: 0,
  penaltyVnd: 0,
  faultPoints: 0,
  faultPenaltyVnd: 0,
  categories: [HISTORY_CATEGORY],
};
const HISTORY_CYCLE = {
  cycleId: "c1",
  sequence: 3,
  firstDay: "2026-10-19",
  lastDay: "2026-11-15",
  state: "closed",
  trial: false,
  weeks: 4,
  weeksClosed: 4,
  cleanWeeks: 2,
  plannedVnd: 10_000_000,
  spentVnd: 9_240_000,
  overLimitVnd: 0,
  penaltyVnd: 0,
  faultPoints: 10,
  faultPenaltyVnd: 150_000,
  categories: [HISTORY_CATEGORY],
};

const BANK_ACCOUNT_EDIT = {
  kind: "spending",
  name: "Daily",
  code: "CT",
  bankBin: "970400",
  holderName: "NGUYEN VAN A",
  mailSender: "alerts@bank.example",
  mailSubjectKeyword: "Balance",
};
const BANK_ACCOUNT_REQUEST = { ...BANK_ACCOUNT_EDIT, accountNumber: "9990000101" };
const BANK_ACCOUNT = {
  ...BANK_ACCOUNT_EDIT,
  id: "acc-1",
  accountNumberMasked: "******0101",
  emailNotificationsConfirmed: false,
};

const BANK_MAIL_SETTING = {
  bankAccountId: "acc-1",
  bankBin: "970400",
  senderKey: "bank",
  senderAddress: "alerts@bank.example",
  bankAccountHint: "0101",
  expectMail: true,
  testState: "waiting",
  testStartedAt: "2026-02-01T00:00:00.000Z",
};

const allowlistEntry = {
  email: "new@example.com",
  addedAt: "2026-02-01T00:00:00.000Z",
  signedIn: false,
  state: null,
};

/** Every route named in docs/web-data-map.md, with the service the data map says serves it. */
const pausedSession = {
  session: {
    id: "s1",
    taskId: "t1",
    startedAt: "2026-11-28T02:00:00.000Z",
    durationMinutes: 25,
    endedAt: null,
    plannedEndAt: "2026-11-28T02:25:00.000Z",
    remainingSeconds: 900,
    phase: "work",
    monitoringPaused: true,
    break: null,
    pause: { startedAt: "2026-11-28T02:10:00.000Z", endsAt: "2026-11-28T02:20:00.000Z" },
    serverNow: "2026-11-28T02:12:00.000Z",
  },
};

const ruleTermsView = {
  cycle: "current",
  cycleId: "22222222-2222-4222-8222-222222222222",
  signed: true,
  terms: {
    tiers: [{ points: 3, amountVnd: 50000 }],
    weeklyCapVnd: 200000,
    withdrawalExtraPercent: 10,
    cleanStreakDays: 14,
    rewardAmountVnd: 200000,
    deductionOrder: ["44444444-4444-4444-8444-444444444444"],
    unlock: { kind: "maturity_date", date: "2027-03-31" },
  },
};

const customRoutine = {
  id: "custom_0123456789ab",
  kind: "custom",
  name: "Exercise",
  time: "17:30",
  leadMinutes: 10,
  level: "off",
  commit: { method: "button", graceMinutes: 0, faultWeight: 1 },
  pendingChange: null,
  inForce: { time: "17:30", dueTime: "17:30", method: "button", graceMinutes: 0, faultWeight: 1 },
  heldChanges: [],
  week: [
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-26",
    "2026-11-27",
    "2026-11-28",
    "2026-11-29",
  ].map((date) => ({ date, mark: "none" })),
  streak: 0,
};

const WEB_ROUTES: WebRoute[] = [
  // admin: the sign-in allowlist
  {
    ...r("GET", "/api/admin/allowlist", "identity", ListAllowlistResponseSchema, {
      entries: [allowlistEntry],
    }),
    admin: true,
    errors: [{ status: 403, error: { code: "gateway.forbidden" } }],
  },
  {
    ...r("POST", "/api/admin/allowlist", "identity", AddAllowlistEntryResponseSchema, {
      entry: allowlistEntry,
    }),
    admin: true,
    request: { schema: AddAllowlistEntryRequestSchema, body: { email: "new@example.com" } },
    errors: [
      { status: 400, error: { code: "identity.invalid_email" } },
      { status: 403, error: { code: "identity.user_limit_reached" } },
    ],
  },
  {
    ...r("DELETE", "/api/admin/allowlist/:email", "identity", RemoveAllowlistEntryResponseSchema, {
      entry: { email: "new@example.com" },
    }),
    admin: true,
    errors: [
      { status: 409, error: { code: "identity.first_admin_protected" } },
      { status: 404, error: { code: "identity.allowlist_entry_not_found" } },
    ],
  },
  // gateway and identity
  r("GET", "/api/me", "gateway", SessionResponseSchema, sessionData),
  {
    ...r("PUT", "/api/profile/locale", "identity", UpdateLocaleResponseSchema, { locale: "en" }),
    request: { schema: UpdateLocaleRequestSchema, body: { locale: "en" } },
    errors: [{ status: 400, error: { code: "identity.invalid_locale" } }],
  },
  r("GET", "/api/settings", "identity", GetSettingsResponseSchema, { values: {} }),
  {
    ...r("PUT", "/api/settings", "identity", UpdateSettingResponseSchema, {
      key: "calendar.time_zone",
      direction: "tightening",
      effectiveFrom: "2026-02-01T00:00:00.000Z",
    }),
    request: {
      schema: UpdateSettingRequestSchema,
      body: { key: "calendar.time_zone", value: "Asia/Ho_Chi_Minh" },
    },
    errors: [
      { status: 400, error: { code: "identity.invalid_setting" } },
      { status: 503, error: { code: "identity.event_unavailable" } },
    ],
  },
  r("GET", "/api/settings/time-zone-switch", "identity"),
  r("GET", "/api/settings/rule-terms", "identity", RuleTermsResponseSchema, ruleTermsView),
  r("GET", "/api/settings/rule-terms?cycle=next", "identity", RuleTermsResponseSchema, {
    ...ruleTermsView,
    cycle: "next",
    signed: false,
  }),
  {
    ...r("PUT", "/api/settings/rule-terms", "identity", RuleTermsResponseSchema, {
      ...ruleTermsView,
      cycle: "next",
      signed: false,
    }),
    request: { schema: UpdateRuleTermRequestSchema, body: { term: "cleanStreakDays", value: 21 } },
    errors: [
      { status: 400, error: { code: "identity.invalid_setting" } },
      { status: 404, error: { code: "identity.no_next_draft" } },
      { status: 409, error: { code: "identity.signed_cycle_locked" } },
      { status: 503, error: { code: "identity.terms_unavailable" } },
    ],
  },
  r("GET", "/api/sender-map", "identity", BankSenderMapResponseSchema, { entries: [] }),
  r("GET", "/api/consents", "identity", ConsentListResponseSchema, { consents: [] }),
  {
    ...r("POST", "/api/consents", "identity", ConsentGrantResponseSchema, {
      consent: {
        kind: "camera",
        textVersion: 1,
        grantedAt: "2026-12-17T03:00:00.000Z",
        revokedAt: null,
      },
    }),
    request: {
      schema: ConsentRequestSchema,
      body: { kind: "camera", textVersion: 1 },
      also: [
        { kind: "google_sync", textVersion: 1 },
        { kind: "apple_calendar_sync", textVersion: 1 },
        { kind: "evidence", textVersion: 2 },
        { kind: "wake_photo", textVersion: 1 },
      ],
    },
    errors: [{ status: 409, error: { code: "identity.consent_text_outdated" } }],
  },
  {
    ...r("DELETE", "/api/consents/:kind", "identity", ConsentRevokeResponseSchema, {
      kind: "google_sync",
      revoked: true,
    }),
    errors: [
      { status: 409, error: { code: "identity.consent_required" } },
      { status: 503, error: { code: "identity.wake_level_unavailable" } },
    ],
  },
  r("GET", "/api/onboarding/checklist", "identity"),
  r("GET", "/api/onboarding/progress", "identity", SetupProgressResponseSchema, {
    state: "onboarding",
    items: [
      { step: "tour", status: "skipped", checked: false, required: false },
      { step: "llm_key", status: "pending", checked: true, required: true },
    ],
    resumeStep: "llm_key",
    missing: ["llm_key"],
  }),
  {
    ...r("POST", "/api/onboarding/steps", "identity", CompleteOnboardingStepResponseSchema, {
      step: "qa_templates",
      skipped: false,
    }),
    request: {
      schema: CompleteOnboardingStepRequestSchema,
      body: { step: "qa_templates", skipped: false },
      also: [{ step: "do_not_disturb", skipped: false }],
    },
    errors: [
      { status: 400, error: { code: "identity.step_required" } },
      { status: 503, error: { code: "identity.event_unavailable" } },
    ],
  },
  {
    ...r("POST", "/api/onboarding/setup-answers", "identity", SetupAnswersResponseSchema, {
      changedKeys: ["routine.wake.time"],
    }),
    // The ten answers of setup step 2.
    request: {
      schema: SetupAnswersRequestSchema,
      body: {
        answers: {
          "routine.wake.time": "06:00",
          "routine.sleep.start": "23:00",
          "schedule.work_start": "08:00",
          "schedule.work_end": "17:30",
          "schedule.best_focus_start": "08:00",
          "schedule.best_focus_end": "12:00",
          "budget.cycle_total_vnd": 9_000_000,
          "budget.cycle_weeks": 4,
          "budget.fixed_costs_note": "Rent",
          "budget.first_account_bank": "ACB",
        },
      },
    },
    errors: [{ status: 400, error: { code: "identity.invalid_setting" } }],
  },
  {
    ...r("POST", "/api/onboarding/finish", "identity", FinishSetupResponseSchema, {
      state: "active",
    }),
    errors: [
      {
        status: 409,
        error: { code: "identity.setup_incomplete", missing: ["llm_key", "bank_accounts"] },
      },
    ],
  },
  r("GET", "/api/auth/google", "identity"),
  r("GET", "/api/auth/google/callback", "identity"),
  r("POST", "/api/auth/sign-out", "identity"),
  // ai
  r("GET", "/api/keys", "ai", ListKeysResponseSchema, {
    keys: [
      {
        provider: "anthropic",
        model: "claude-sonnet-1",
        keyId: "key_1",
        valid: true,
        role: "primary",
        lastTest: { at: "2026-12-20T08:00:00.000Z", result: "ok" },
      },
    ],
    nextCursor: null,
  }),
  {
    ...r("POST", "/api/keys/test", "ai", TestKeyResponseSchema, {
      key: {
        provider: "anthropic",
        model: "claude-sonnet-1",
        keyId: "key_1",
        valid: true,
        role: "primary",
        lastTest: { at: "2026-12-20T08:00:00.000Z", result: "unreachable" },
      },
      models: ["claude-sonnet-1"],
      fetchedAt: "2026-12-19T08:00:00.000Z",
    }),
    errors: [
      { status: 404, error: { code: "ai.key_not_found" } },
      { status: 503, error: { code: "ai.secrets_unavailable" } },
      { status: 500, error: { code: "ai.key_test_failed" } },
    ],
  },
  r("GET", "/api/models", "ai", ListModelsResponseSchema, {
    models: ["claude-sonnet-1"],
    fetchedAt: "2026-12-20T08:00:00.000Z",
    lastTest: { at: "2026-12-20T08:00:00.000Z", result: "ok" },
  }),
  {
    ...r("POST", "/api/keys", "ai", SaveKeyResponseSchema, {
      key: {
        provider: "anthropic",
        model: "claude-sonnet-1",
        keyId: "key_1",
        valid: true,
        role: "primary",
      },
      models: ["claude-sonnet-1"],
    }),
    request: { schema: SaveKeyRequestSchema, body: { apiKey: "sk-ant-example" } },
    errors: [
      { status: 400, error: { code: "ai.invalid_request" } },
      { status: 422, error: { code: "ai.provider_unknown" } },
      { status: 503, error: { code: "ai.secrets_unavailable" } },
      { status: 500, error: { code: "ai.key_save_failed" } },
    ],
  },
  {
    ...r("POST", "/api/chat/message", "ai", ChatMessageResponseSchema, {
      messageId: "m1",
      reply: { text: "Hehe, here is one for you too." },
      pendingConfirmations: [],
      degraded: false,
    }),
    // The messages screen sends free text or a command, and a sticker (ADR 0121).
    request: {
      schema: ChatMessageRequestSchema,
      body: { text: "/today" },
      also: [{ sticker: "bear_hug" }],
    },
  },
  {
    ...r("POST", "/api/ai/remarks", "ai", RemarkResponseSchema, {
      text: "Keep going.",
      source: "fallback",
    }),
    // The facts of the budget overview.
    request: {
      schema: RemarkRequestSchema,
      body: {
        screen: "budget",
        facts: { weekPercent: 10, unknownCount: 1, unknownVnd: 40_000 },
        locale: "en",
      },
    },
  },
  r("GET", "/api/ai/commands/custom", "ai", ListCustomCommandsResponseSchema, { custom: [] }),
  r("POST", "/api/ai/commands/custom", "ai", CustomCommandMutationResponseSchema, {}),
  r("POST", "/api/ai/commands/custom/try", "ai", CustomCommandMutationResponseSchema, {}),
  r("PUT", "/api/ai/commands/custom/:name", "ai", CustomCommandMutationResponseSchema, {}),
  r("DELETE", "/api/ai/commands/custom/:name", "ai", CustomCommandMutationResponseSchema, {}),
  r("GET", "/api/ai/memories", "ai", ListMemoriesResponseSchema, {
    memories: [
      {
        id: "m1",
        fact: "Likes green tea",
        source: "user_edit",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    limits: { maxFactLength: 300 },
  }),
  {
    ...r("PUT", "/api/ai/memories/:id", "ai", UpdateMemoryResponseSchema, {
      memory: {
        id: "m1",
        fact: "Likes tea",
        source: "user_edit",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    }),
    request: { schema: UpdateMemoryRequestSchema, body: { fact: "Likes tea" } },
  },
  r("DELETE", "/api/ai/memories/:id", "ai", DeleteMemoryResponseSchema, {}),
  r("GET", "/api/ai/commands/system", "ai", ListSystemCommandsResponseSchema, { commands: [] }),
  // notify
  r("GET", "/api/notify/action-items", "notify", ActionItemsResponseSchema, {
    items: [
      {
        kind: "penalty_due",
        ownerService: "rules",
        ref: "penalty-1",
        title: {
          key: "rules.action.penalty_due",
          params: { amountVnd: 50_000, dueDate: "2026-11-30" },
        },
        openedAt: "2026-11-28T00:00:00.000Z",
        urgent: true,
        dueAt: "2026-11-30T16:59:59.000Z",
        link: "/penalties",
        messagedAt: "2026-11-28T01:05:00.000Z",
        inNextDigest: false,
      },
    ],
    doneTodayCount: 1,
    nextDigest: { itemCount: 2, message: { key: "notify.todo_digest", params: { count: 2 } } },
  }),
  // One full thread of the Messages artboard: a digest, a user message, an open question with
  // options, an answered question and the sticker the user sent.
  r("GET", "/api/notify/inbox", "notify", InboxResponseSchema, {
    items: [
      {
        id: "i1",
        class: "digest",
        messageKey: "notify.digest.morning",
        params: { count: 6, occurredAt: "2026-12-20T02:00:00.000Z", amountVnd: 2_240_000 },
        question: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        topic: "task",
        author: "bot",
        text: null,
        origin: null,
        delivery: "telegram",
        digestKind: "morning",
        answer: null,
        sticker: null,
      },
      {
        id: "i2",
        class: "reply",
        messageKey: "notify.thread.user",
        params: {},
        question: null,
        createdAt: "2026-12-20T01:05:00.000Z",
        topic: "money",
        author: "user",
        text: "I just transferred 40k and forgot the code.",
        origin: "web",
        delivery: null,
        digestKind: null,
        answer: null,
        sticker: null,
      },
      {
        id: "i3",
        class: "question",
        messageKey: "notify.question.budget_category",
        params: { amountVnd: 40_000, occurredAt: "2026-12-20T01:02:00.000Z" },
        question: {
          id: "q1",
          sourceService: "budget",
          kind: "budget_category",
          options: [
            { value: "cat-food", labelKey: "category.food", label: "Food" },
            { value: "cat-move", labelKey: "category.move", label: "Transport" },
          ],
          expiresAt: "2026-12-21T01:02:00.000Z",
          state: "answered",
        },
        createdAt: "2026-12-20T01:05:30.000Z",
        topic: "money",
        author: "bot",
        text: null,
        origin: null,
        delivery: "telegram",
        digestKind: null,
        answer: { value: "cat-food", label: "Food", channel: "web" },
        sticker: null,
      },
      {
        id: "i4",
        class: "reply",
        messageKey: "notify.thread.user",
        params: {},
        question: null,
        createdAt: "2026-12-20T02:40:00.000Z",
        topic: "other",
        author: "user",
        text: "sleepy",
        origin: "web",
        delivery: null,
        digestKind: null,
        answer: null,
        sticker: "sleepy",
      },
    ],
    nextCursor: null,
  }),
  r("POST", "/api/notify/questions/answer", "notify", AnswerQuestionResponseSchema, {
    state: "answered",
    accepted: true,
  }),
  r("GET", "/api/notify/commands/suggest", "notify", CommandSuggestResponseSchema, {
    items: [{ name: "task", matchedAs: "viec", description: "Add a task." }],
  }),
  r("GET", "/api/notify/channels/telegram", "notify", TelegramChannelStatusResponseSchema, {
    connected: false,
    linked: false,
    botUsername: null,
  }),
  {
    ...r("POST", "/api/notify/channels/telegram", "notify", ConnectTelegramBotResponseSchema, {
      botUsername: "my_bot",
    }),
    request: {
      schema: ConnectTelegramBotRequestSchema,
      body: { botToken: "1:a", botUsername: "my_bot" },
    },
    errors: [{ status: 400, error: { code: "notify.invalid_bot" } }],
  },
  r("GET", "/api/notify/channels/discord", "notify", DiscordChannelStatusResponseSchema, {
    connected: false,
    linked: false,
    applicationId: null,
  }),
  {
    ...r("POST", "/api/notify/channels/discord", "notify", ConnectDiscordBotResponseSchema, {
      applicationId: "123456",
      interactionsUrl: "https://app.example.test/api/notify/webhooks/discord/x",
    }),
    request: {
      schema: ConnectDiscordBotRequestSchema,
      body: { botToken: "t", applicationId: "123456", publicKey: "ab" },
    },
    errors: [{ status: 400, error: { code: "notify.invalid_bot" } }],
  },
  ...["telegram", "discord"].map((channel) => ({
    ...r(
      "POST",
      `/api/notify/channels/${channel}/confirm`,
      "notify",
      ConfirmChannelResponseSchema,
      {
        linked: true,
      },
    ),
    request: { schema: ConfirmChannelRequestSchema, body: { code: "012345" } },
    errors: [
      { status: 400, error: { code: "notify.invalid_code" } },
      { status: 400, error: { code: "notify.code_expired" } },
      { status: 429, error: { code: "notify.too_many_attempts" } },
    ],
  })),
  ...["telegram", "discord"].map((channel) => ({
    ...r("POST", `/api/notify/channels/${channel}/test`, "notify", SendTestMessageResponseSchema, {
      delivered: true,
    }),
    errors: [
      { status: 409, error: { code: "notify.not_linked" } },
      { status: 502, error: { code: "notify.not_delivered" } },
    ],
  })),
  {
    ...r("GET", "/api/push/public-key", "notify", PushPublicKeyResponseSchema, {
      publicKey: "BAb",
    }),
    errors: [{ status: 503, error: { code: "notify.push_unavailable" } }],
  },
  {
    ...r("POST", "/api/push/subscriptions", "notify", PushSubscriptionResponseSchema, { id: "p1" }),
    request: {
      schema: PushSubscriptionRequestSchema,
      body: { endpoint: "https://push.example.test/1", keys: { p256dh: "BAb", auth: "a" } },
    },
    errors: [{ status: 400, error: { code: "notify.invalid_subscription" } }],
  },
  {
    ...r("DELETE", "/api/push/subscriptions", "notify"),
    request: { schema: UnsubscribeSchema, body: { endpoint: "https://push.example.test/1" } },
    noContent: true,
  },
  // ingest
  r("GET", "/api/ingest/bank-mail-settings", "ingest", BankMailSettingListResponseSchema, {
    settings: [BANK_MAIL_SETTING],
  }),
  {
    ...r(
      "PUT",
      "/api/ingest/bank-mail-settings/:accountId",
      "ingest",
      BankMailSettingResponseSchema,
      BANK_MAIL_SETTING,
    ),
    request: {
      schema: SaveBankMailSettingRequestSchema,
      body: { senderAddress: "alerts@bank.example", expectMail: true },
    },
    errors: [
      { status: 404, error: { code: "not_found" } },
      { status: 422, error: { code: "unknown_sender", details: { field: "senderAddress" } } },
    ],
  },
  r(
    "POST",
    "/api/ingest/bank-mail-settings/:accountId/test",
    "ingest",
    BankMailSettingResponseSchema,
    BANK_MAIL_SETTING,
  ),
  r("GET", "/api/ingest/forwarding/address", "ingest", ForwardingAddressResponseSchema, {
    address: "u-7f3k9@in.example.test",
    pendingConfirmationCode: null,
    confirmationExpiresAt: null,
  }),
  r("GET", "/api/ingest/forwarding/pending", "ingest", ForwardingPendingResponseSchema, {
    pendingConfirmationCode: null,
    confirmationLink: null,
    confirmationExpiresAt: null,
  }),
  r("GET", "/api/ingest/receipts/:id", "ingest", ReceiptViewResponseSchema, {
    state: "needs_confirmation",
    receipt: {
      receiptId: "r1",
      bankTransactionRef: "FT1",
      bankAccountHint: "MAIN",
      direction: "out",
      amountVnd: 120_000,
      currency: "VND",
      counterparty: null,
      memo: "Coffee with a friend",
      occurredAt: "2026-11-26T08:02:00.000Z",
      source: "llm",
      fxProvisional: false,
    },
  }),
  {
    ...r(
      "POST",
      "/api/ingest/receipts/:id/confirm-template",
      "ingest",
      ConfirmTemplateResponseSchema,
      {
        state: "parsed",
      },
    ),
    request: { schema: ConfirmTemplateRequestSchema, body: { receiptId: "r1", accept: true } },
    errors: [
      { status: 404, error: { code: "not_found" } },
      { status: 409, error: { code: "no_verified_read" } },
    ],
  },
  // monitor
  r("GET", "/api/monitor/sessions/:id/summary", "monitor", SessionSummaryResponseSchema, {
    sessionId: "ms1",
    distractionCount: 1,
    faultPoints: 1,
    log: [
      {
        at: "2026-11-28T02:05:00.000Z",
        kind: "reason_given",
        messageKey: "monitor.log.reason_given",
        params: { reasonKind: "restroom" },
        faultPoints: 1,
      },
    ],
  }),
  r("POST", "/api/monitor/breaks/start", "monitor", MonitorBreakResponseSchema, {
    breakId: "b1",
    allowedUntil: "2026-11-28T02:10:00.000Z",
  }),
  r("POST", "/api/monitor/breaks/end", "monitor", MonitorBreakResponseSchema, {
    breakId: "b1",
    allowedUntil: "2026-11-28T02:10:00.000Z",
  }),
  r("POST", "/api/monitor/heartbeat", "monitor", HeartbeatResponseSchema, { nudges: [] }),
  r("POST", "/api/monitor/reasons", "monitor", GiveReasonResponseSchema, {
    ticketId: "tk1",
    state: "answered",
    scoredAs: "honest",
  }),
  r("GET", "/api/monitor/tickets/open", "monitor", OpenReasonTicketResponseSchema, {
    ticket: null,
  }),
  // sync
  r("GET", "/api/sync/status", "sync", SyncStatusResponseSchema, { links: [] }),
  r("GET", "/api/sync/calendar/status", "sync", CalendarStatusResponseSchema, {
    google: {
      connected: true,
      lastSyncedAt: "2026-12-16T03:00:00.000Z",
      lastResult: "ok",
      accountLabel: null,
    },
    apple: { connected: false, lastSyncedAt: null, lastResult: null, accountLabel: null },
    nextAutoSyncAt: "2026-12-16T03:15:00.000Z",
  }),
  {
    ...r("POST", "/api/sync/calendar/now", "sync", SyncCalendarNowResponseSchema, {
      results: [{ provider: "google", ok: true, at: "2026-12-16T03:00:00.000Z" }],
    }),
    request: { schema: SyncCalendarNowRequestSchema, body: { provider: "google" } },
  },
  r("GET", "/api/sync/calendar/reconciliation", "sync", CalendarReconciliationResponseSchema, {
    ...calendarReconciliation,
  }),
  r("POST", "/api/sync/calendar/compare", "sync", CalendarReconciliationResponseSchema, {
    ...calendarReconciliation,
  }),
  r(
    "DELETE",
    "/api/sync/calendar/connections/:provider",
    "sync",
    DisconnectCalendarResponseSchema,
    {
      disconnected: true,
    },
  ),
  r("POST", "/api/sync/export", "sync", SheetExportResponseSchema, { export: sheetExport }),
  r("GET", "/api/sync/export", "sync", LastSheetExportResponseSchema, { export: null }),
  r("POST", "/api/sync/export/periods", "sync", SheetPeriodExportsResponseSchema, {
    periods: [sheetPeriodExport],
  }),
  r("GET", "/api/sync/export/periods", "sync", SheetPeriodExportsResponseSchema, {
    periods: [sheetPeriodExport],
  }),
  {
    ...r("POST", "/api/sync/link/start", "sync", StartLinkResponseSchema, {
      authorizationUrl: "https://accounts.example.com/auth",
    }),
    request: { schema: StartLinkRequestSchema, body: { target: "calendar" } },
  },
  {
    ...r("POST", "/api/sync/link/apple", "sync", AppleConnectResponseSchema, { connected: true }),
    request: {
      schema: AppleConnectRequestSchema,
      body: { appleId: "user@example.test", appPassword: "abcd-efgh-ijkl-mnop" },
    },
    errors: [{ status: 422, error: { code: "invalid_credentials", message: "refused" } }],
  },
  // budget
  r("GET", "/api/budget/accounts", "budget", BankAccountListResponseSchema, {
    accounts: [BANK_ACCOUNT],
  }),
  {
    ...r("POST", "/api/budget/accounts", "budget", BankAccountResponseSchema, {
      account: BANK_ACCOUNT,
    }),
    request: { schema: CreateBankAccountRequestSchema, body: BANK_ACCOUNT_REQUEST },
    errors: [
      { status: 400, error: { code: "budget.account_invalid", details: { field: "code" } } },
    ],
  },
  {
    ...r("PUT", "/api/budget/accounts/:id", "budget", BankAccountResponseSchema, {
      account: BANK_ACCOUNT,
    }),
    request: { schema: UpdateBankAccountRequestSchema, body: BANK_ACCOUNT_EDIT },
    errors: [{ status: 404, error: { code: "budget.account_not_found" } }],
  },
  r("DELETE", "/api/budget/accounts/:id", "budget", DeleteBankAccountResponseSchema, {
    accountId: "acc-1",
  }),
  r("GET", "/api/budget/overview", "budget", BudgetOverviewResponseSchema, {
    cycle: {
      id: "c1",
      sequence: 1,
      weeks: 4,
      firstDay: "2026-11-23",
      state: "running",
      openedAt: "2026-11-23T00:00:00.000Z",
      closedAt: null,
      commitmentId: "k1",
    },
    weekIndex: 1,
    cycleTotalVnd: 10_000_000,
    weekLimitVnd: 2_500_000,
    weekSpentVnd: 225_000,
    cycleSpentVnd: 920_000,
    cycleRemainingVnd: 9_080_000,
    todaySpentVnd: 105_000,
    todayInVnd: 0,
    weekInVnd: 0,
    cycleInVnd: 10_000_000,
    bankAccounts: [],
    categories: [
      {
        category: {
          id: "c1",
          name: "Food",
          shortCode: "AU",
          priority: "need",
          kind: "variable",
          countsTowardSurplus: true,
          bankAccountId: "a1",
          cycleLimitVnd: 3_200_000,
          wantOrder: null,
        },
        weeklyLimitVnd: 800_000,
        spentVnd: 60_000,
        remainingVnd: 740_000,
        cycleSpentVnd: 270_000,
        cycleRemainingVnd: 2_930_000,
      },
    ],
    transactions: [
      {
        id: "t1",
        receiptId: "r1",
        bankAccountId: "a1",
        direction: "out",
        amountVnd: 60_000,
        occurredAt: "2026-11-28T05:14:00.000Z",
        memo: "Lunch",
        counterparty: null,
        transactionType: "planned_transfer",
        reconciliationResult: "matched",
        categoryId: "c1",
        plannedItemId: null,
        cycleId: "c1",
        weekIndex: 1,
        linkedTransactionId: null,
        adjustmentOf: null,
      },
      {
        id: "funding-r2",
        receiptId: "r2",
        bankAccountId: "a1",
        direction: "in",
        amountVnd: 10_000_000,
        occurredAt: "2026-11-23T00:05:00.000Z",
        memo: "MW-F-C01-CT",
        counterparty: null,
        transactionType: "cycle_funding",
        reconciliationResult: "matched",
        categoryId: null,
        plannedItemId: null,
        cycleId: "c1",
        weekIndex: 1,
        linkedTransactionId: null,
        adjustmentOf: null,
        fundingCode: "MW-F-C01-CT",
      },
    ],
    anomalies: [
      {
        id: "a1",
        kind: "unknown_transaction",
        subjectRef: "txn:t2",
        expense: {
          amountVnd: 40_000,
          occurredAt: "2026-11-28T01:02:00.000Z",
          memo: "",
          offeredCategoryIds: ["c1"],
        },
      },
      {
        id: "confirm-r2",
        kind: "needs_confirmation",
        subjectRef: "receipt:r2",
        receipt: {
          receiptId: "r2",
          reason: "new_layout",
          direction: "out",
          amountVnd: 120_000,
          occurredAt: "2026-11-26T08:02:00.000Z",
          memo: "Coffee with a friend",
          shortCode: "AN",
        },
      },
      {
        id: "balance-discrepancy-b1-2026-11-26T09:00:00.000Z",
        kind: "missing_receipt",
        subjectRef: "account:b1",
        missingReceipt: {
          bankAccountId: "b1",
          gapVnd: 25_000,
          takenAt: "2026-11-26T09:00:00.000Z",
          suggestedCategoryId: "c1",
        },
      },
    ],
  }),
  r("GET", "/api/budget/history/cycles", "budget", BudgetHistoryCyclesResponseSchema, {
    items: [HISTORY_CYCLE],
    page: 1,
    pageSize: 20,
    total: 1,
  }),
  r("GET", "/api/budget/history/weeks", "budget", BudgetHistoryWeeksResponseSchema, {
    items: [HISTORY_WEEK],
    page: 1,
    pageSize: 20,
    total: 1,
  }),
  r("GET", "/api/budget/history/export", "budget", BudgetHistoryExportResponseSchema, {
    weeks: [{ ...HISTORY_WEEK, transactions: [HISTORY_TRANSACTION] }],
    cycles: [{ ...HISTORY_CYCLE, transactions: [HISTORY_TRANSACTION] }],
  }),
  r("GET", "/api/budget/debts", "budget", DebtListResponseSchema, { debts: [] }),
  {
    ...r(
      "POST",
      "/api/budget/debts",
      "budget",
      DebtResponseSchema,
      debtData("receivable", "open", 0),
    ),
    request: {
      schema: CreateDebtRequestSchema,
      body: {
        kind: "receivable",
        person: "Minh",
        amountVnd: 500000,
        dueAt: null,
        fundingCategoryId: null,
      },
    },
    errors: [{ status: 400, error: { code: "budget.invalid_debt" } }],
  },
  {
    ...r(
      "POST",
      "/api/budget/debts/:id/write-off",
      "budget",
      DebtResponseSchema,
      debtData("receivable", "written_off", 200000),
    ),
    errors: [{ status: 409, error: { code: "budget.debt_closed" } }],
  },
  {
    ...r(
      "POST",
      "/api/budget/debts/:id/paid",
      "budget",
      DebtResponseSchema,
      debtData("payable", "settled", 500000),
    ),
    errors: [{ status: 404, error: { code: "budget.debt_not_found" } }],
  },
  r("GET", "/api/budget/over-limit", "budget", OverLimitResponseSchema, {
    items: [
      {
        cycleId: "c1",
        cycleSequence: 3,
        weekIndex: 2,
        weekFirstDay: "2026-11-02",
        weekLastDay: "2026-11-08",
        categoryId: "cat-1",
        categoryName: "Food",
        shortCode: "AN",
        priority: "want",
        weeklyLimitVnd: 500_000,
        spentVnd: 650_000,
        excessVnd: 150_000,
        deductionVnd: 150_000,
        deductedFromWeekIndex: 3,
        deductedFromWeekFirstDay: "2026-11-09",
        penaltyDebt: false,
        receiptCount: 4,
      },
    ],
  }),
  r("GET", "/api/budget/sample-cycle", "budget"),
  r("GET", "/api/budget/plan/checks", "budget", PlanChecksResponseSchema, {
    ok: false,
    problems: [
      {
        code: "category_without_account",
        messageKey: "budget.plan_check.category_without_account",
        params: { name: "Food" },
        link: { tab: "categories", entityId: "cat-1", field: "bankAccountId" },
      },
    ],
  }),
  r("GET", "/api/budget/plan/checks?cycle=next", "budget", PlanChecksResponseSchema, {
    ok: false,
    problems: [
      {
        code: "penalty_tier_amount_descending",
        messageKey: "budget.plan_check.penalty_tier_amount_descending",
        params: { tier: 2, previous: 1 },
        link: { tab: "rules", entityId: null, field: "tiers" },
      },
    ],
  }),
  r("GET", "/api/budget/sheet", "budget", BudgetSheetResponseSchema, {
    cycle: SHEET_CYCLE,
    readOnly: false,
    fixedCostsNote: null,
    tabs: { categories: [SHEET_ROW] },
  }),
  r("GET", "/api/budget/sheet?cycle=next", "budget", BudgetSheetResponseSchema, {
    cycle: {
      id: "c2",
      state: "draft",
      firstDay: "2026-12-14",
      lastDay: "2027-01-10",
      weeks: 4,
      weekIndex: null,
      totalVnd: 10_000_000,
      weekSplit: "even",
      weekLimitsVnd: [2_500_000, 2_500_000, 2_500_000, 2_500_000],
      signedAt: "2026-12-10T01:00:00.000Z",
    },
    readOnly: false,
    fixedCostsNote: null,
    tabs: { categories: [] },
  }),
  r("GET", "/api/budget/sheet?tab=accounts", "budget", BudgetSheetAccountsResponseSchema, {
    cycle: { id: "c1", state: "running", firstDay: "2026-11-16" },
    readOnly: false,
    fixedCostsNote: null,
    tabs: {
      accounts: [
        {
          entityId: "acc-1",
          cells: [{ field: "kind", value: "spending", editable: false }],
          categories: [{ id: "cat-1", name: "Food" }],
          cycleAmountVnd: 1_500_000,
        },
      ],
    },
  }),
  r(
    "GET",
    "/api/budget/sheet?tab=accounts&cycle=next",
    "budget",
    BudgetSheetAccountsResponseSchema,
    {
      cycle: { id: "c2", state: "draft", firstDay: "2026-12-14" },
      readOnly: false,
      fixedCostsNote: null,
      tabs: { accounts: [] },
    },
  ),
  r("POST", "/api/budget/sheet/cells", "budget", BudgetSheetCellEditResponseSchema, {
    status: "applied",
    stored: 3_000_000,
    capped: true,
    requested: 4_000_000,
  }),
  {
    ...r("POST", "/api/budget/sheet/cycle", "budget", CycleWriteResponseSchema, {
      stored: 2_500_000,
      capped: true,
      requested: 3_000_000,
      cycle: SHEET_CYCLE,
    }),
    request: {
      schema: CycleWriteRequestSchema,
      body: { field: "weekLimitVnd", weekIndex: 2, value: 3_000_000 },
      also: [
        { field: "totalVnd", value: 10_000_000 },
        { field: "weekSplit", value: "manual" },
        { field: "moveRest", weekIndex: 4 },
      ],
    },
  },
  {
    ...r("POST", "/api/budget/sheet/categories", "budget", CategoryWriteResponseSchema, {
      stored: 3_000_000,
      capped: true,
      requested: 4_000_000,
      rows: [SHEET_ROW],
    }),
    request: {
      schema: CategoryWriteRequestSchema,
      body: { action: "set", entityId: "cat-1", field: "cycleLimitVnd", value: 4_000_000 },
      also: [
        { action: "add" },
        { action: "delete", entityId: "cat-1" },
        { action: "spreadRemaining" },
      ],
    },
  },
  r("GET", "/api/budget/transfers", "budget"),
  r("GET", "/api/budget/funding", "budget", BudgetFundingResponseSchema, {
    cycle: {
      id: "c2",
      sequence: 2,
      weeks: 4,
      firstDay: "2026-12-14",
      state: "draft",
      openedAt: null,
      closedAt: null,
      commitmentId: null,
    },
    accounts: [
      {
        bankAccountId: "a1",
        name: "Spending account",
        code: "CT",
        requiredVnd: 7_600_000,
        memo: "MW-F-C02-CT",
        funded: false,
      },
    ],
  }),
  r("GET", "/api/budget/funding?cycle=next", "budget", BudgetFundingResponseSchema, {
    cycle: {
      id: "c2",
      sequence: 2,
      weeks: 4,
      firstDay: "2026-12-14",
      state: "draft",
      openedAt: null,
      closedAt: null,
      commitmentId: null,
    },
    accounts: [
      {
        bankAccountId: "a1",
        name: "Spending account",
        code: "CT",
        requiredVnd: 7_600_000,
        memo: "MW-F-C02-CT",
        funded: false,
      },
    ],
  }),
  r("POST", "/api/budget/cycles/next-draft", "budget", NextCycleDraftResponseSchema, {
    cycle: {
      id: "c2",
      sequence: 2,
      weeks: 4,
      firstDay: "2026-12-14",
      state: "draft",
      openedAt: null,
      closedAt: null,
      commitmentId: null,
    },
  }),
  r("POST", "/api/budget/balance-snapshots", "budget"),
  {
    ...r(
      "POST",
      "/api/budget/transactions/:id/category",
      "budget",
      CategoryCorrectionResponseSchema,
      {
        result: "reclassified",
        week: {
          cycleId: "c1",
          weekIndex: 2,
          excessVnd: 150_000,
          items: [
            {
              cycleId: "c1",
              cycleSequence: 3,
              weekIndex: 2,
              weekFirstDay: "2026-11-02",
              weekLastDay: "2026-11-08",
              categoryId: "cat-1",
              categoryName: "Food",
              shortCode: "AN",
              priority: "want",
              weeklyLimitVnd: 500_000,
              spentVnd: 650_000,
              excessVnd: 150_000,
              deductionVnd: 150_000,
              deductedFromWeekIndex: 3,
              deductedFromWeekFirstDay: "2026-11-09",
              penaltyDebt: false,
              receiptCount: 4,
            },
          ],
        },
      },
    ),
    request: { schema: CategoryCorrectionRequestSchema, body: { categoryId: "cat-2" } },
  },
  {
    ...r(
      "POST",
      "/api/budget/anomalies/:id/category",
      "budget",
      AnswerUnknownExpenseResponseSchema,
      {
        anomalyId: "a1",
        transactionId: "t1",
        categoryId: "c1",
      },
    ),
    request: { schema: AnswerUnknownExpenseRequestSchema, body: { categoryId: "c1" } },
    errors: [{ status: 409, error: { code: "budget.anomaly_already_answered" } }],
  },
  {
    ...r(
      "POST",
      "/api/budget/anomalies/:id/balance-gap",
      "budget",
      AnswerBalanceGapResponseSchema,
      { anomalyId: "a2", categoryId: "c1", transactionId: "t2", amountVnd: 25_000 },
    ),
    request: {
      schema: AnswerBalanceGapRequestSchema,
      body: { target: "bank_fee", expectedGapVnd: 25_000 },
    },
    errors: [
      { status: 400, error: { code: "budget.category_not_offered" } },
      { status: 404, error: { code: "budget.anomaly_not_found" } },
      { status: 409, error: { code: "budget.cycle_not_running" } },
      { status: 409, error: { code: "budget.gap_changed" } },
    ],
  },
  // rules
  r("GET", "/api/contracts/status", "rules", ContractStatusResponseSchema, {
    state: "signed",
    cycleId: "22222222-2222-4222-8222-222222222222",
    contractId: "33333333-3333-4333-8333-333333333333",
    contractRequired: false,
    looseningLockedUntil: "2026-11-29T17:00:00.000Z",
    signedAt: "2026-11-16T01:00:00.000Z",
    thresholds: [{ points: 3, amountVnd: 50000 }],
    weeklyCapVnd: 200000,
    penaltySavingsUnlock: { kind: "goal", value: "goal-1" },
  }),
  {
    ...r("POST", "/api/contracts/sign", "rules", SignContractResponseSchema, {
      contract: {
        id: "33333333-3333-4333-8333-333333333333",
        cycleId: "22222222-2222-4222-8222-222222222222",
        version: 1,
        signedAt: "2026-11-16T01:00:00.000Z",
        summary: {
          budgetRules: {},
          supervisionWindows: [],
          thresholds: [{ points: 3, amountVnd: 50000 }],
          weeklyCapVnd: 200000,
          commitRoutines: [],
          penaltySavingsUnlock: { kind: "goal", value: "goal-1" },
        },
      },
    }),
    request: {
      schema: SignContractRequestSchema,
      body: { cycleId: "22222222-2222-4222-8222-222222222222" },
    },
    errors: [
      { status: 409, error: { code: "budget.plan_invalid", details: { problems: [] } } },
      {
        status: 409,
        error: { code: "budget.account_unconfirmed", details: { accountIds: ["a1"] } },
        details: AccountUnconfirmedDetailsSchema,
      },
      { status: 503, error: { code: "budget.terms_unavailable" } },
    ],
  },
  r("GET", "/api/faults", "rules", ListFaultsResponseSchema, {
    faults: [faultEntry],
    nextCursor: null,
  }),
  {
    ...r("POST", "/api/faults/:id/answer", "rules", AnswerFaultResponseSchema, {
      fault: faultEntry,
    }),
    request: {
      schema: AnswerFaultRequestSchema,
      body: {
        reasonText: "The camera cover was stuck",
        evidenceKind: "device_error",
        files: [{ name: "error.png", mimeType: "image/png", dataBase64: "aGVsbG8=" }],
      },
      also: [{ reasonText: "Slept badly", evidenceKind: null, files: [] }],
    },
    errors: answerFaultErrors,
  },
  r("GET", "/api/faults?status=final&week=2026-12-14", "rules", ListFaultsResponseSchema, {
    faults: [],
  }),
  r("GET", "/api/faults/evidence-catalogue", "rules", EvidenceCatalogueResponseSchema, {
    rows: [
      {
        key: "abandoned_habit",
        faultType: "routine_missed",
        kinds: ["proof_of_time"],
        ruleKey: "rules.evidence_rule.abandoned_habit",
      },
    ],
  }),
  r("GET", "/api/faults/summary", "rules", FaultSummaryResponseSchema, {
    counts: { pending_reason: 1, recorded: 1, under_review: 1, final: 6 },
    total: 9,
    weekFirstDay: "2026-12-14",
    today: "2026-12-16",
    weekCountedPoints: 1,
    weekUnderReviewCount: 1,
    tierReached: null,
    scaleMax: 20,
    cleanWeekStreak: 0,
    reasonQuotaLeft: { camera_off: 3 },
  }),
  r("GET", "/api/rewards", "rules", RewardsResponseSchema, {
    streakDays: 17,
    wholeWeeks: 2,
    runningWeekCleanDays: 3,
    runningWeekFirstDay: "2026-12-14",
    nextUnlockDays: 28,
    amountVnd: 200000,
    categoryId: null,
    unlocked: [
      {
        weekId: "2026-W47",
        unlockedAt: "2026-11-23T00:05:00.000Z",
        streakDays: 28,
        amountVnd: 200000,
        categoryId: null,
      },
    ],
  }),
  r("GET", "/api/penalties", "rules", ListPenaltiesResponseSchema, {
    penalties: [],
    suspendedTotalVnd: 0,
  }),
  // The data map names the path; the web always adds `points` and `cycle`.
  r("GET", "/api/penalties/preview", "rules"),
  r("GET", "/api/penalties/preview?points=7", "rules", PenaltyPreviewResponseSchema, {
    tierPoints: 6,
    penaltyVnd: 100_000,
    paidVnd: 100_000,
    carriedVnd: 0,
    firstCategoryId: null,
  }),
  r("GET", "/api/penalties/preview?points=12&cycle=next", "rules", PenaltyPreviewResponseSchema, {
    tierPoints: 10,
    penaltyVnd: 200_000,
    paidVnd: 150_000,
    carriedVnd: 50_000,
    firstCategoryId: "cat-1",
  }),
  r("GET", "/api/penalties/weeks", "rules", WeeklyPenaltiesResponseSchema, {
    weeks: [
      {
        weekId: "2026-W47",
        firstDay: "2026-11-16",
        points: 4,
        tierPoints: 3,
        waivedCount: 1,
        issuedVnd: 50000,
        status: "paid",
        penaltyId: "11111111-1111-4111-8111-111111111111",
        transferCode: "MW-PH-C3W3-GT",
        dueDate: "2026-11-30T00:00:00.000Z",
        deductions: [
          {
            categoryId: "22222222-2222-4222-8222-222222222222",
            categoryName: "Entertainment",
            amountVnd: 50000,
          },
        ],
        paidAt: "2026-11-25T08:30:00.000Z",
        matchedReceiptId: "33333333-3333-4333-8333-333333333333",
      },
    ],
    paidTotalVnd: 50000,
  }),
  // schedule
  r("GET", "/api/checklist", "schedule"),
  r("POST", "/api/sleep/activity", "schedule"),
  {
    ...r("POST", "/api/tasks/start", "schedule", StartTaskResponseSchema, {
      task: { ...task, state: "in_progress" },
    }),
    request: { schema: StartTaskRequestSchema, body: { taskId: "t1" } },
    errors: taskErrors,
  },
  {
    ...r("POST", "/api/tasks/complete", "schedule", CompleteTaskResponseSchema, {
      task: { ...task, state: "done" },
    }),
    request: { schema: CompleteTaskRequestSchema, body: { taskId: "t1" } },
    errors: [...taskErrors, { status: 409, error: { code: "schedule.task_subtasks_open" } }],
  },
  r("GET", "/api/tasks/:id", "schedule", GetTaskResponseSchema, { task }),
  r("POST", "/api/tasks/:id/finish-early", "schedule", FinishEarlyResponseSchema, {
    task: { ...task, state: "done" },
    session: null,
  }),
  r("POST", "/api/tasks/:id/leave", "schedule", LeaveResponseSchema, {
    leave: {
      id: "l1",
      taskId: "t1",
      day: "2026-11-28",
      reason: "Doctor",
      monitored: false,
      requestedAt: "2026-11-28T02:35:00.000Z",
    },
    task,
  }),
  r("GET", "/api/sessions/active", "schedule", ActiveSessionResponseSchema, pausedSession),
  r("GET", "/api/sessions/:id", "schedule", GetSessionResponseSchema, pausedSession),
  {
    ...r("POST", "/api/sessions/start", "schedule", StartSessionResponseSchema, pausedSession),
    request: { schema: StartSessionRequestSchema, body: { taskId: "t1", durationMinutes: 25 } },
  },
  {
    ...r("POST", "/api/sessions/:id/stop", "schedule", StopSessionResponseSchema, pausedSession),
    request: { schema: StopSessionRequestSchema, body: { reason: "interruption" } },
  },
  r("POST", "/api/sessions/:id/pause", "schedule", PauseSessionResponseSchema, pausedSession),
  r("POST", "/api/sessions/:id/resume", "schedule", ResumeSessionResponseSchema, pausedSession),
  r("GET", "/api/wake/today", "schedule", WakeTodayResponseSchema, {
    wake: {
      challengeId: "w1",
      messageKey: "routine.wake_challenge.fingers",
      params: { n: 3 },
      expiresAt: "2026-11-27T23:40:00.000Z",
      state: "graded",
      grade: "pass",
      wakeAt: "2026-11-27T23:30:00.000Z",
      wakeTime: "2026-11-27T23:31:00.000Z",
      minutesLate: 1,
      onTime: true,
    },
  }),
  r("GET", "/api/weeks/current", "schedule", CurrentWeekResponseSchema, {
    week: { id: "w1", firstDay: "2026-11-23", state: "active" },
  }),
  r("GET", "/api/weeks/:id/review", "schedule", WeeklyReviewResponseSchema, { review }),
  r("GET", "/api/timetable-rows", "schedule", TimetableRowsResponseSchema, {
    rows: [timetableRow],
  }),
  {
    ...r("POST", "/api/timetable-rows", "schedule", SaveTimetableRowResponseSchema, {
      row: timetableRow,
    }),
    request: { schema: SaveTimetableRowRequestSchema, body: rowInput },
    errors: rowErrors,
  },
  {
    ...r("PUT", "/api/timetable-rows/:id", "schedule", SaveTimetableRowResponseSchema, {
      row: timetableRow,
    }),
    request: { schema: SaveTimetableRowRequestSchema, body: rowInput },
    errors: rowErrors,
  },
  {
    ...r("DELETE", "/api/timetable-rows/:id", "schedule", DeleteTimetableRowResponseSchema, {
      row: { ...timetableRow, pendingChange: { ...pendingChange, removal: true } },
    }),
    errors: [{ status: 409, error: { code: "schedule.row_locked" } }],
  },
  r("GET", "/api/timetable-rows/day/:date", "schedule", DayTimetableResponseSchema, {
    date: "2026-11-28",
    dayOff: false,
    blocks: [{ ...dayBlock, pendingChange }],
  }),
  r("GET", "/api/timetable-rows/days", "schedule", DaysResponseSchema, {
    from: "2026-11-23",
    to: "2026-11-29",
    days: [
      {
        date: "2026-11-28",
        dayOff: false,
        outcome: "in_progress",
        blocks: [{ ...dayBlock, pendingChange }],
      },
    ],
  }),
  r("POST", "/api/timetable-rows/:id/open", "schedule", TimetableRowResponseSchema, {
    row: { ...timetableRow, locked: false },
  }),
  r("POST", "/api/timetable-rows/:id/cancel-pending", "schedule", TimetableRowResponseSchema, {
    row: { ...timetableRow, pendingChange: null },
  }),
  r("GET", "/api/days-off", "schedule", DaysOffResponseSchema, dates),
  {
    ...r("POST", "/api/days-off", "schedule", DaysOffResponseSchema, dates),
    request: { schema: DayOffRequestSchema, body: { date: "2026-11-30" } },
    errors: dayOffPast,
  },
  {
    ...r("DELETE", "/api/days-off/:date", "schedule", DaysOffResponseSchema, dates),
    errors: dayOffPast,
  },
  r("GET", "/api/routines", "schedule", ListRoutinesResponseSchema, {
    today: "2026-11-27",
    routines: [
      {
        id: "wake",
        kind: "wake",
        name: null,
        time: "06:30",
        leadMinutes: 0,
        level: "commit",
        commit: { method: "photo_challenge", graceMinutes: 15, faultWeight: 1 },
        pendingChange: { to: "track", effectiveFrom: "2026-11-29T17:00:00.000Z" },
        inForce: {
          time: "06:30",
          dueTime: "06:30",
          method: "photo_challenge",
          graceMinutes: 15,
          faultWeight: 2,
        },
        heldChanges: [{ field: "faultWeight", effectiveFrom: "2026-11-29T17:00:00.000Z" }],
        week: [
          "2026-11-23",
          "2026-11-24",
          "2026-11-25",
          "2026-11-26",
          "2026-11-27",
          "2026-11-28",
          "2026-11-29",
        ].map((date, i) => ({ date, mark: i < 4 ? "kept" : "none" })),
        streak: 4,
      },
    ],
  }),
  {
    ...r("POST", "/api/routines/level-changes", "schedule", ChangeRoutineLevelResponseSchema, {
      change: {
        routineId: "wake",
        from: "commit",
        to: "track",
        effectiveFrom: "2026-11-29T17:00:00.000Z",
      },
    }),
    request: {
      schema: ChangeRoutineLevelRequestSchema,
      body: { routineId: "wake", from: "commit", to: "track" },
    },
    errors: [
      { status: 409, error: { code: "schedule.wake_photo_consent_required" } },
      { status: 503, error: { code: "schedule.consent_unavailable" } },
      { status: 400, error: { code: "schedule.method_not_allowed" } },
    ],
  },
  r(
    "DELETE",
    "/api/routines/level-changes/:routineId",
    "schedule",
    CancelRoutineLevelChangeResponseSchema,
    {
      cancelled: true,
    },
  ),
  {
    ...r("POST", "/api/routines/checkins", "schedule", RecordRoutineCheckinResponseSchema, {
      recorded: true,
    }),
    request: { schema: RecordRoutineCheckinRequestSchema, body: { routineId: "lunch" } },
  },
  {
    ...r("POST", "/api/routines", "schedule", CreateRoutineResponseSchema, {
      routine: customRoutine,
    }),
    request: {
      schema: CreateRoutineRequestSchema,
      body: { name: "Exercise", time: "17:30", level: "remind" },
    },
  },
  {
    ...r("PUT", "/api/routines/:id", "schedule", UpdateRoutineResponseSchema, {
      routine: customRoutine,
    }),
    request: {
      schema: UpdateRoutineRequestSchema,
      body: { time: "17:30", leadMinutes: 10, commit: { graceMinutes: 0 } },
    },
    errors: [
      { status: 409, error: { code: "schedule.wake_photo_consent_required" } },
      { status: 503, error: { code: "schedule.consent_unavailable" } },
      { status: 400, error: { code: "schedule.method_not_allowed" } },
    ],
  },
  r("DELETE", "/api/routines/:id", "schedule", DeleteRoutineResponseSchema, {
    deleted: false,
    pendingChange: { to: "off", effectiveFrom: "2026-11-29T17:00:00.000Z" },
  }),
];

/**
 * Routes of the web data map that only services call: the gateway answers 404 (#1493), so they are
 * checked against monitor directly. monitor/test/focus-route-schemas.test.ts validates its real
 * responses against the same schemas.
 */
const MONITOR_SERVICE_ROUTES: WebRoute[] = [
  r("POST", "/api/monitor/sessions/start", "monitor", MonitorStartSessionResponseSchema, {
    sessionId: "ms1",
    startedAt: "2026-11-28T02:00:00.000Z",
  }),
  r("POST", "/api/monitor/sessions/:id/end", "monitor", MonitorEndSessionResponseSchema, {
    sessionId: "ms1",
    endedAt: "2026-11-28T02:25:00.000Z",
  }),
];

/**
 * Routes that do not work yet. The key is `METHOD path`; the value names the backend gap in
 * docs/web-data-map.md ("Backend gaps") that will add it. ADR 0041 describes the rule: a gap
 * that starts to exist fails the test until it is removed here, so this table only shrinks.
 */
const KNOWN_GAPS: Record<string, string> = {};

const keyOf = (route: Pick<WebRoute, "method" | "path">) => `${route.method} ${route.path}`;
const sample = (path: string) => path.replace(/:[A-Za-z]+/g, "x1");
const canonical = (path: string) => path.replace(/:[A-Za-z]+/g, ":p");

const SERVICES_DIR = join(__dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/**
 * Routes a service registers, found by scanning its source for `.get("/x")`, `.post<...>("/x")`,
 * a path held in a `const NAME = "/x"` constant, and a `for (const [url] of [...]) app.post(url`
 * loop. A route registered any other way is invisible here and shows up as missing.
 */
function registeredRoutes(service: Service): Set<string> {
  const found = new Set<string>();
  const add = (method: string, path: string) =>
    found.add(`${method.toUpperCase()} ${canonical(path)}`);
  const direct = /\.(get|post|put|delete|patch)(?:<[^()]*>)?\(\s*(?:["`](\/[^"`]*)["`]|([A-Z_]+))/g;
  const loop =
    /for \(const \[(\w+)[^\]]*\] of \[([\s\S]*?)\] as const\)\s*\w+\.(get|post|put|delete|patch)\(\1/g;
  const files = sourceFiles(join(SERVICES_DIR, service, "src")).map((f) => readFileSync(f, "utf8"));
  const constants = new Map<string, string>();
  for (const text of files) {
    for (const m of text.matchAll(/const ([A-Z_]+)\s*=\s*["`](\/[^"`]*)["`]/g)) {
      constants.set(m[1] as string, m[2] as string);
    }
  }
  for (const text of files) {
    for (const m of text.matchAll(direct)) {
      const path = m[2] ?? constants.get(m[3] as string);
      if (path) add(m[1] as string, path);
    }
    for (const m of text.matchAll(loop)) {
      for (const p of (m[2] as string).matchAll(/["`](\/[^"`]*)["`]/g)) {
        add(m[3] as string, p[1] as string);
      }
    }
  }
  return found;
}

const registry = new Map<Service, Set<string>>();
function serves(service: Service, method: Method, upstreamPath: string): boolean {
  if (!registry.has(service)) registry.set(service, registeredRoutes(service));
  const wanted = upstreamPath.split("/");
  return [...registry.get(service)!].some((entry) => {
    const [m, path = ""] = entry.split(" ");
    const segments = path.split("/");
    return (
      m === method &&
      segments.length === wanted.length &&
      segments.every((seg, i) => seg === ":p" || seg === wanted[i])
    );
  });
}

type Call = { url: string; method: string; body: unknown };
type Refusal = NonNullable<WebRoute["errors"]>[number];

function build(fixture?: unknown, refusal?: Refusal, noContent?: boolean, admin?: boolean) {
  const session = admin
    ? { ...sessionData, user: { ...user, role: "admin" }, fresh: true }
    : sessionData;
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url === "http://identity/sessions/verify") return json(200, { ok: true, data: session });
    const sent = init.body ? await new Response(init.body).text() : "";
    const body = sent ? (JSON.parse(sent) as unknown) : undefined;
    calls.push({ url, method: init.method ?? "GET", body });
    if (refusal) return json(refusal.status, { ok: false, error: refusal.error });
    if (noContent) return new Response(null, { status: 204 });
    return json(200, { ok: true, data: fixture ?? {} });
  }) as unknown as typeof fetch;
  const names: Service[] = [
    "identity",
    "budget",
    "schedule",
    "rules",
    "ai",
    "notify",
    "ingest",
    "monitor",
    "sync",
  ];
  const upstreams = Object.fromEntries(names.map((n) => [n, `http://${n}`])) as Record<
    string,
    string
  >;
  const app = createApp(
    loadConfig({ SESSION_SECRET: "x".repeat(32), LOG_LEVEL: "silent" }),
    {},
    {
      fetch: fetchFn,
      upstreams: upstreams as unknown as NonNullable<Parameters<typeof createApp>[2]>["upstreams"],
    },
  );
  return { app, calls };
}

/** Drives one route through the gateway and reports where it went. */
async function probe(route: WebRoute, refusal?: Refusal) {
  const { app, calls } = build(route.fixture, refusal, route.noContent, route.admin);
  const res = await app.inject({
    method: route.method,
    url: sample(route.path),
    headers: { cookie: "mw_session=good" },
    payload:
      route.method === "GET" || (route.method === "DELETE" && !route.request)
        ? undefined
        : (route.request?.body ?? {}),
  });
  await app.close();
  const call = calls[0];
  const upstream = call ? new URL(call.url) : undefined;
  return {
    res,
    service: upstream?.hostname as Service | undefined,
    upstreamPath: upstream?.pathname,
    upstreamQuery: upstream?.search,
    forwarded: call?.body,
  };
}

/** Why a route is not working, or undefined when it exists end to end. */
async function problem(route: WebRoute): Promise<string | undefined> {
  const { service, upstreamPath } = await probe(route);
  if (route.owner === "gateway") return undefined;
  if (service !== route.owner) {
    return `the gateway forwards it to ${service ?? "nobody"}, not ${route.owner}`;
  }
  if (!serves(route.owner, route.method, upstreamPath ?? "")) {
    return `${route.owner} does not register ${route.method} ${upstreamPath}`;
  }
  return undefined;
}

describe("web route contract (docs/web-data-map.md)", () => {
  const working = WEB_ROUTES.filter((route) => !(keyOf(route) in KNOWN_GAPS));

  it.each(working.map((route) => [keyOf(route), route] as const))(
    "route exists at the gateway: %s",
    async (name, route) => {
      const why = await problem(route);
      expect(
        why,
        `route missing: ${name}: ${why}. Fix it or add it to KNOWN_GAPS.`,
      ).toBeUndefined();
    },
  );

  it.each(working.filter((route) => route.schema).map((route) => [keyOf(route), route] as const))(
    "response validates against its contract schema: %s",
    async (name, route) => {
      const { res } = await probe(route);
      expect(res.statusCode, name).toBe(200);
      const parsed = route.schema!.safeParse(res.json());
      expect(parsed.success, `${name}: ${parsed.error?.message ?? ""}`).toBe(true);
    },
  );

  it.each(working.filter((route) => route.request).map((route) => [keyOf(route), route] as const))(
    "request validates against its contract schema: %s",
    async (name, route) => {
      const { schema, body, also = [] } = route.request!;
      for (const sent of [body, ...also]) {
        const { forwarded } = await probe({ ...route, request: { schema, body: sent } });
        const parsed = schema.safeParse(forwarded);
        expect(parsed.success, `${name}: ${parsed.error?.message ?? ""}`).toBe(true);
      }
    },
  );

  it.each(working.filter((route) => route.errors).map((route) => [keyOf(route), route] as const))(
    "refusals validate against the contract schema: %s",
    async (name, route) => {
      for (const refusal of route.errors!) {
        const { res } = await probe(route, refusal);
        expect(res.statusCode, name).toBe(refusal.status);
        const parsed = route.schema!.safeParse(res.json());
        expect(parsed.success, `${name}: ${parsed.error?.message ?? ""}`).toBe(true);
        if (refusal.details) {
          const details = refusal.details.safeParse(res.json().error.details);
          expect(details.success, `${name}: ${details.error?.message ?? ""}`).toBe(true);
        }
      }
    },
  );

  it.each(
    working.filter((route) => route.noContent).map((route) => [keyOf(route), route] as const),
  )("answers 204 without a body: %s", async (name, route) => {
    const { res } = await probe(route);
    expect(res.statusCode, name).toBe(204);
    expect(res.body, name).toBe("");
  });

  it.each(
    working.filter((route) => route.path.includes("?")).map((route) => [keyOf(route), route]),
  )("forwards the query string: %s", async (_name, route) => {
    const { path } = route as WebRoute;
    const { upstreamQuery } = await probe(route as WebRoute);
    expect(upstreamQuery).toBe(path.slice(path.indexOf("?")));
  });

  it.each(MONITOR_SERVICE_ROUTES.map((route) => [keyOf(route), route] as const))(
    "service-only route exists on monitor and not at the gateway: %s",
    async (name, route) => {
      const upstreamPath = sample(route.path).replace(/^\/api\/monitor/, "");
      expect(serves("monitor", route.method, upstreamPath), name).toBe(true);
      expect(route.schema!.safeParse({ ok: true, data: route.fixture }).success, name).toBe(true);
      const { res, service } = await probe(route);
      expect(res.statusCode, name).toBe(404);
      expect(service, name).toBeUndefined();
    },
  );

  it.each(Object.entries(KNOWN_GAPS))("known gap still missing: %s (%s)", async (name, gap) => {
    const route = WEB_ROUTES.find((candidate) => keyOf(candidate) === name);
    expect(route, `KNOWN_GAPS lists ${name}, which is not in WEB_ROUTES`).toBeDefined();
    const why = await problem(route!);
    expect(
      why,
      `${name} now exists (gap ${gap}); remove it from KNOWN_GAPS so the list shrinks`,
    ).toBeDefined();
  });

  it("forwards the fault filters to rules", async () => {
    const route = WEB_ROUTES.find((candidate) => candidate.path.startsWith("/api/faults?"))!;
    const { app, calls } = build(route.fixture);
    await app.inject({
      method: "GET",
      url: route.path,
      headers: { cookie: "mw_session=good" },
    });
    await app.close();
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/faults");
    expect(url.searchParams.get("status")).toBe("final");
    expect(url.searchParams.get("week")).toBe("2026-12-14");
  });

  it("lists every route and path named in docs/web-data-map.md", () => {
    const doc = readFileSync(join(__dirname, "..", "..", "..", "docs", "web-data-map.md"), "utf8");
    const known = new Set(
      [...WEB_ROUTES, ...MONITOR_SERVICE_ROUTES].map((route) => canonical(route.path)),
    );
    const missing = new Set<string>();
    for (const m of doc.matchAll(/`([^`]*\/api\/[^`]*)`/g)) {
      for (const part of (m[1] as string).split(/[\s,]+/)) {
        if (!part.startsWith("/api/") || part.includes("*")) continue;
        const path = canonical(part.split("?")[0] as string).replace(/\/$/, "");
        if (!known.has(path)) {
          missing.add(path);
        }
      }
    }
    expect([...missing], "paths in the data map missing from WEB_ROUTES").toEqual([]);
  });
});
