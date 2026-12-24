import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { servicePort, type AppConfig } from "@my-wife/config";
import {
  SERVICE_NAMES,
  type ActionItemKind,
  type EventEnvelope,
  type ServiceName,
} from "@my-wife/contracts";
import type { CreateApp, ServiceDeps } from "@my-wife/service-kit";
import {
  createApp as ai,
  createEvidenceConsentReader,
  createModelCheck,
  createWakeConsentReader as createAiWakeConsentReader,
} from "@my-wife/ai";
import {
  createApp as budget,
  createReceiptReader,
  createRuleTermsReader,
  createReceiptStateReader,
  createRejectionCheck,
  createSettingsReader as createBudgetSettingsReader,
  createWeekFaultReader,
  type BudgetDeps,
} from "@my-wife/budget";
import { createApp as gateway } from "@my-wife/gateway";
import {
  createApp as identity,
  createSetupChecks,
  createSignedCycleLockReader,
  createRuleContextReader,
  createSignedTermsReader,
  createWakeLevelReader,
  type IdentityDeps,
} from "@my-wife/identity";
import {
  createApp as ingest,
  createRuntimeDeps,
  mailDomainOf,
  MemoryForwardingAddressStore,
  MemoryForwardingStore,
  MemoryBankMailStore,
  MemoryIngestStore,
  type IngestDeps,
} from "@my-wife/ingest";
import {
  createApp as monitor,
  createFocusSessionReader,
  createAccountStandingReader,
  createMonitoredBlocksReader,
  createUserIdsReader,
  createSessionFaultsReader,
  createSessionOutcomeReader,
  createSettingsReader as createMonitorSettingsReader,
  createUrgentSender,
  type MonitorJobs,
  type MonitorServiceDeps,
} from "@my-wife/monitor";
import {
  channelSecretKey,
  createActionItemService,
  createActionItemSettingsReader,
  createAiChat,
  createAiCommandSource,
  createApp as notify,
  createDeployedWakeCheckin,
  createDeployedWakeLookup,
  createDeployedWakePhotos,
  createChannelServices,
  createPushFromEnv,
  createUserLocaleReader,
  type InMemoryInbox,
  InMemoryPushStore,
  type PushService,
  webhookBaseUrl,
} from "@my-wife/notify";
import {
  createApp as rules,
  createFaultQuestionSender,
  createAiEvidenceReader,
  createBudgetReaders,
  createSigningGate,
  createFaultSettingsReader,
  createUserSettingsReaders,
  type RulesDeps,
} from "@my-wife/rules";
import {
  createActionItemPublisher,
  createApp as schedule,
  createWakePorts,
  createWakeConsentReader,
  createSettingsReader,
  type ScheduleDeps,
} from "@my-wife/schedule";
import {
  createApp as sync,
  createConsentReader,
  googleCalendarClientFromEnv,
  InMemoryAppleCredentialStore,
  type AppleCredentialStore,
  type AppleSetupDeps,
  createDemoCalendar,
  InMemoryChosenProviders,
  type ChosenProviderStore,
  createFakeSheetsClient,
  createHistorySource,
  createTimetableSource,
  InMemoryLinkStore,
  InMemorySheetExportStore,
  SheetExportService,
  sheetLabels,
  type CalendarCoordinator,
  type LinkStore,
  type SheetsClient,
} from "@my-wife/sync";
import { createOfflineGoogle, offlineCalDav } from "./offline-calendar";
import { signInDeps } from "./sign-in";
import { createTemplateReads, type TemplateReads } from "./template-reads";

type ScheduleApp = Awaited<ReturnType<typeof schedule>>;
type MonitorApp = Awaited<ReturnType<typeof monitor>>;
type BudgetApp = Awaited<ReturnType<typeof budget>>;
type NotifyApp = Awaited<ReturnType<typeof notify>>;

const FACTORIES: Record<ServiceName, CreateApp> = {
  gateway,
  identity,
  budget,
  ingest,
  schedule,
  monitor,
  rules,
  ai,
  notify,
  sync,
};

export type Runner = {
  urls: Record<ServiceName, string>;
  /** Routes an event to its in-process consumers, as the bus would (also used by tests). */
  publish(event: EventEnvelope): Promise<void>;
  /** Runs the rules trial job with an injected `now`; business code never reads the clock. */
  runTrialJob(now: Date): Promise<void>;
  /** Publishes the late-task action items with an injected `now`. */
  runActionItemJob(now: Date): Promise<void>;
  /** notify's retries, and what quiet hours held once its time passed; reads notify's clock. */
  runNoticeRetries(): Promise<void>;
  /**
   * Records that the bot messaged the user separately about an open action item, at `at`
   * (the seed backdates it; notify stamps the service clock otherwise). False when none is open.
   */
  markActionItemMessaged(
    userId: string,
    ref: { ownerService: ServiceName; kind: ActionItemKind; ref: string },
    at: Date,
  ): Promise<boolean>;
  /** Ends due work sessions with an injected `now`. */
  runSessionJob(now: Date): Promise<void>;
  /** Advances the bedtime state machines with an injected `now`. */
  runSleepJob(now: Date): Promise<void>;
  /** Books or closes unknown spend past its deadline with an injected `now`. */
  runUnknownDeadlineJob(now: Date): Promise<void>;
  /** Closes the budget cycles whose end has passed. */
  runCycleCloseJob(now: Date): Promise<void>;
  /** Applies the deferred week closes that have ended and republishes owed budget events. */
  runOwedEventRetryJob(now: Date): Promise<void>;
  /** Checks missing heartbeats with an injected `now`. */
  runGapCheck(now: Date): Promise<void>;
  /** Opens tickets for monitored blocks that were not started, with an injected `now`. */
  runLateStartCheck(now: Date): Promise<void>;
  /** Sends, escalates and expires urgent messages with an injected `now`. */
  runUrgentJob(now: Date): Promise<void>;
  /** Summarises long conversations, as the timer of ai's deployed app does. */
  runSummaryJob(): Promise<void>;
  /** The three monitoring jobs, for the real-time timers of `main.ts`. */
  monitorJobs: MonitorJobs;
  /** The schedule service and its jobs, for `startScheduledJobs` in `main.ts`. */
  scheduleJobs: ScheduleApp;
  stop(): Promise<void>;
};

export type RunnerOptions = {
  /** Let the OS pick ports (tests). */
  ephemeralPorts?: boolean;
  deps?: ServiceDeps;
  /** Environment the sign-in wiring is read from (default: `process.env`). */
  env?: Record<string, string | undefined>;
  /** Extra dependencies for the identity service (for example a pre-seeded store). */
  identity?: IdentityDeps;
  /** Extra dependencies for the rules service (publisher, stores, settings reader). */
  rules?: RulesDeps;
  /** Extra dependencies for the schedule service (publisher, clock, settings reader). */
  schedule?: ScheduleDeps;
  /** Extra dependencies for the monitor service (publisher, clock, settings reader, stores). */
  monitor?: MonitorServiceDeps;
  /** Extra dependencies for the budget service (store, settings reader, receipt reader). */
  budget?: BudgetDeps;
  /** Extra dependencies for the ai service (publisher, clock, vision model, settings reader). */
  ai?: Parameters<typeof ai>[1];
  /**
   * The chat bot routes are always mounted, in memory. These replace the Telegram and Discord
   * servers (tests, demo), the clock and web push (demo; by default read from the environment).
   */
  notify?: {
    telegramBaseUrl?: string;
    discordBaseUrl?: string;
    now?: () => Date;
    push?: PushService;
    /**
     * Collect penalties, faults and open questions as action items, as notify's main.ts does.
     * Off by default: the demo seed writes its own items.
     */
    collectActionItems?: boolean;
    /** A shared inbox, so the demo seed can add messages the services do not send yet. */
    inbox?: InMemoryInbox;
  };
  /**
   * The ingest webhook and the forwarding routes are always mounted, wired as in ingest's
   * main.ts: addresses of this process, consent and sender map read from identity, the real
   * DKIM verifier and a random webhook secret (or `INGEST_WEBHOOK_SECRET`). Stores are in
   * memory, the domain is `DOMAIN` or `mywife.example`. Anything given here replaces that.
   */
  ingest?: Partial<IngestDeps>;
  /**
   * The sync service always serves the calendar routes. Without these, nothing is connected and
   * nothing syncs; given a link store and coordinator (the demo seed), their state is reported.
   * Sheet exports go to a fake in-memory client; a user with a ready `sheets` link may export.
   */
  sync?: {
    links?: LinkStore;
    coordinator?: CalendarCoordinator;
    /** Calendars connected in setup; pass the store the coordinator reads. */
    chosenProviders?: ChosenProviderStore;
    sheets?: SheetsClient;
    now?: () => Date;
    /** Apple credentials; pass the same store the coordinator reads to report the connection. */
    apple?: AppleCredentialStore;
    /** Answers Apple's CalDAV calls; the default is the offline stand-in. */
    fetch?: AppleSetupDeps["fetch"];
  };
  /** Called with every event routed in process, before delivery (tests, tracing). */
  onEvent?: (event: EventEnvelope) => void;
  /** Called after a consumer service has handled an event. */
  onDelivered?: (
    service: "budget" | "rules" | "schedule" | "notify" | "monitor",
    event: EventEnvelope,
  ) => void;
};

/** Mounts the ten services in this one Node process (ADR 0007). */
export async function startAll(config: AppConfig, opts: RunnerOptions = {}): Promise<Runner> {
  const apps: FastifyInstance[] = [];
  const urls = {} as Record<ServiceName, string>;
  let summaryJob: (() => Promise<unknown>) | undefined;
  let trialJob: ((now: Date) => Promise<void>) | undefined;
  let actionItemJob: ((now: Date) => Promise<unknown>) | undefined;
  let actionItemService: ReturnType<typeof createActionItemService> | undefined;
  /** When set, the action items of notify read this time instead of the service clock. */
  let actionItemClock: Date | undefined;
  let sessionJob: ((now: Date) => Promise<unknown>) | undefined;
  let sleepJob: ((now: Date) => Promise<unknown>) | undefined;
  let budgetApp: BudgetApp | undefined;
  let monitorApp: MonitorApp | undefined;
  let notifyApp: NotifyApp | undefined;
  let scheduleApp: ScheduleApp | undefined;
  let ingestWiring: IngestDeps | undefined;
  let templateReads: TemplateReads | undefined;
  const post = async (url: string, event: EventEnvelope, service: string) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    if (!res.ok) throw new Error(`${service} rejected ${event.type}: ${res.status}`);
  };
  /**
   * In-process stand-in for the NATS delivery each service main.ts sets up: events a service
   * publishes reach the consumers directly, with the same envelope the bus would carry.
   */
  const deliver = async (event: EventEnvelope): Promise<void> => {
    opts.onEvent?.(event);
    const to = (
      service: "budget" | "rules" | "schedule" | "notify" | "monitor",
      run: () => Promise<void> | undefined,
    ) => Promise.resolve(run()).then(() => opts.onDelivered?.(service, event));
    const jobs: Array<Promise<void>> = [];
    if (event.type.startsWith("ask.")) {
      jobs.push(to("notify", () => notifyApp?.onAsk(event)));
    }
    switch (event.type) {
      case "onboarding.step_completed":
        jobs.push(
          to("budget", () => budgetApp?.onOnboardingStepCompleted(event)),
          to("schedule", () => scheduleApp?.onOnboardingStepCompleted(event)),
        );
        break;
      case "receipt.parsed":
        jobs.push(
          to("budget", () => budgetApp?.onReceiptParsed(event)),
          to("rules", () => post(`${urls.rules}/events/receipt-parsed`, event, "rules")),
        );
        break;
      case "receipt.test_read":
        jobs.push(to("budget", () => budgetApp?.onTestRead(event)));
        break;
      case "template.read_requested":
        templateReads?.request(event);
        break;
      case "receipt.unknown":
        jobs.push(to("budget", () => budgetApp?.onReceiptUnknown(event)));
        break;
      case "notify.reply_received":
        jobs.push(
          to("budget", () => budgetApp?.onReplyReceived(event)),
          to("schedule", () => scheduleApp?.onReplyReceived(event)),
        );
        break;
      case "contract.signed":
        jobs.push(
          to("budget", () => budgetApp?.onContractSigned(event)),
          to("rules", () => post(`${urls.rules}/events/contract-signed`, event, "rules")),
        );
        break;
      case "week.closed":
        jobs.push(
          to("budget", () => budgetApp?.onWeekClosed(event)),
          // As in rules' event-streams.ts: the week's penalty, then the clean-week reward.
          to("rules", async () => {
            await post(`${urls.rules}/events/week-closed`, event, "rules");
            await post(`${urls.rules}/events/week-closed-reward`, event, "rules");
          }),
        );
        break;
      case "week.planned":
        jobs.push(to("budget", () => budgetApp?.onWeekPlanned(event)));
        break;
      case "overspend.detected":
        jobs.push(
          to("rules", () => post(`${urls.rules}/events/overspend-detected`, event, "rules")),
        );
        break;
      case "cycle.opened":
        jobs.push(to("rules", () => post(`${urls.rules}/events/cycle-opened`, event, "rules")));
        break;
      case "cycle.closed":
        jobs.push(to("rules", () => post(`${urls.rules}/events/cycle-closed`, event, "rules")));
        break;
      case "fault.detected":
        jobs.push(to("rules", () => post(`${urls.rules}/events/fault-detected`, event, "rules")));
        break;
      case "fault.signal_ended":
        jobs.push(
          to("rules", () => post(`${urls.rules}/events/fault-signal-ended`, event, "rules")),
        );
        break;
      case "routine.late_detected":
        jobs.push(to("rules", () => post(`${urls.rules}/events/routine-late`, event, "rules")));
        break;
      case "routine.late_withdrawn":
        jobs.push(
          to("rules", () => post(`${urls.rules}/events/routine-withdrawn`, event, "rules")),
        );
        break;
      case "urgent.sent":
        jobs.push(to("rules", () => post(`${urls.rules}/events/urgent-sent`, event, "rules")));
        break;
      case "reason.given":
        jobs.push(to("rules", () => post(`${urls.rules}/events/reason-given`, event, "rules")));
        break;
      case "special_mode.started":
        jobs.push(
          to("budget", () => budgetApp?.onSpecialModeStarted(event)),
          to("rules", () => post(`${urls.rules}/events/special-mode`, event, "rules")),
        );
        break;
      case "anomaly.resolved":
        jobs.push(to("notify", () => notifyApp?.onAnomalyResolved(event)));
        break;
      case "routine.reminder_due":
      case "review.ready":
        jobs.push(to("notify", () => notifyApp?.onScheduleNotice(event)));
        break;
      case "user.updated":
        jobs.push(to("notify", () => notifyApp?.onUserUpdated(event)));
        break;
      case "penalty.issued":
        jobs.push(to("notify", () => notifyApp?.onPenaltyIssued(event)));
        break;
    }
    if (event.type.startsWith("session.")) {
      jobs.push(to("monitor", () => monitorApp?.onScheduleSession(event)));
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  };
  /** Runs the service's own publisher, then routes the event in process. */
  const publishVia =
    (own?: (event: EventEnvelope) => void | Promise<void>) => async (event: EventEnvelope) => {
      await own?.(event);
      await deliver(event);
    };
  try {
    for (const name of SERVICE_NAMES) {
      const extra =
        name === "identity"
          ? opts.identity
          : name === "rules"
            ? opts.rules
            : name === "schedule"
              ? opts.schedule
              : name === "monitor"
                ? opts.monitor
                : name === "budget"
                  ? opts.budget
                  : name === "ai"
                    ? opts.ai
                    : undefined;
      let deps: ServiceDeps | undefined = extra ? { ...opts.deps, ...extra } : opts.deps;
      if (name === "schedule") {
        // Identity starts before schedule; its URL is read lazily, per request.
        const own = opts.schedule?.readSettings;
        const stored = createSettingsReader(() => urls.identity);
        // The I-am-up button of the wake message; ai and notify are read per request.
        const wake = createWakePorts({ aiUrl: () => urls.ai, notifyUrl: () => urls.notify });
        const withSettings: ScheduleDeps = {
          ...deps,
          readSettings: own ?? stored,
          // A committed photo wake-up needs the consent identity holds.
          hasWakePhotoConsent:
            opts.schedule?.hasWakePhotoConsent ?? createWakeConsentReader(() => urls.identity),
          // Notify starts after schedule; its URL is read lazily as well.
          publishActionItems:
            opts.schedule?.publishActionItems ?? createActionItemPublisher(() => urls.notify),
          sendWakeMessage: opts.schedule?.sendWakeMessage ?? wake.sendWakeMessage,
          // A chat that cannot be reached never fails a recorded check-in.
          sendReply:
            opts.schedule?.sendReply ??
            ((userId, message) => wake.sendReply(userId, message).catch(() => undefined)),
          sendCheckinReply: opts.schedule?.sendCheckinReply ?? wake.sendCheckinReply,
          // Only questions, focus sessions, reminders, late routines, the week close, the weekly
          // review and special modes have a consumer here.
          publish: async (event) => {
            await opts.schedule?.publish?.(event);
            if (
              /^(ask|session)\.|^(routine\.(reminder_due|late_detected)|week\.closed|review\.ready|special_mode\.started)$/.test(
                event.type,
              )
            ) {
              await deliver(event);
            }
          },
        };
        deps = withSettings;
      }
      if (name === "notify") {
        // Action items live in memory; digests are not delivered in this runner.
        const actionItems = createActionItemService({
          now: () => actionItemClock ?? (opts.schedule?.now ?? (() => new Date()))(),
          // Identity starts before notify; its URL is read per request.
          settings: { get: (userId) => createActionItemSettingsReader(urls.identity)(userId) },
          sendDigest: async () => {},
        });
        actionItemService = actionItems;
        // In memory, so a random key is enough when none is configured.
        const secretKey = channelSecretKey(config.secretsMasterKey) ?? randomBytes(32);
        // Without VAPID keys in the environment the push routes answer an error code.
        const push =
          opts.notify?.push ??
          createPushFromEnv(opts.env ?? process.env, {
            secretKey,
            store: new InMemoryPushStore(),
            now: opts.notify?.now ?? (() => new Date()),
          });
        const channels = createChannelServices({
          secretKey,
          publicBaseUrl: webhookBaseUrl((opts.env ?? process.env).WEB_URL),
          clock: { now: opts.notify?.now ?? (() => new Date()) },
          publish: deliver,
          telegramBaseUrl: opts.notify?.telegramBaseUrl,
          discordBaseUrl: opts.notify?.discordBaseUrl,
          locale: config.uiLanguage,
        });
        // `publish` lets a web answer reach the owning service (`notify.reply_received`).
        deps = {
          ...deps,
          ...channels,
          // Identity starts before notify; its URL is read per request.
          userLocale: (userId: string) => createUserLocaleReader(urls.identity)(userId),
          dispatchSettings: {
            get: (userId: string) => createActionItemSettingsReader(urls.identity)(userId),
          },
          wakeCheckin: createDeployedWakeCheckin({ scheduleUrl: () => urls.schedule }),
          wakePhotos: createDeployedWakePhotos({
            scheduleUrl: () => urls.schedule,
            aiUrl: () => urls.ai,
          }),
          openWakeChallenge: createDeployedWakeLookup({ scheduleUrl: () => urls.schedule }),
          push,
          actionItems,
          ...(opts.notify?.collectActionItems
            ? {
                collectActionItems: {
                  rulesUrl: () => urls.rules,
                  budgetUrl: () => urls.budget,
                  aiUrl: () => urls.ai,
                  ingestUrl: () => urls.ingest,
                },
              }
            : {}),
          ...(opts.notify?.inbox ? { inbox: opts.notify.inbox } : {}),
          // The ai service is started later; its URL is read per request.
          commandSource: createAiCommandSource(() => urls.ai),
          chat: createAiChat(() => urls.ai),
          publish: deliver,
          now: opts.notify?.now ?? opts.schedule?.now,
        } as ServiceDeps;
      }
      if (name === "identity") {
        const own = opts.identity?.publish;
        const withPublish: IdentityDeps = {
          ...signInDeps(opts.env ?? process.env),
          ...deps,
          // The checked services start after identity; their URLs are read per request.
          checks: {
            ...createSetupChecks({
              notifyUrl: () => urls.notify,
              aiUrl: () => urls.ai,
              budgetUrl: () => urls.budget,
              ingestUrl: () => urls.ingest,
            }),
            ...opts.identity?.checks,
          },
          // Rules starts after identity; its URL is read per request.
          signedCycleLock:
            opts.identity?.signedCycleLock ??
            createSignedCycleLockReader({ rulesUrl: () => urls.rules }),
          // The wake-up level keeps `wake_photo` while at commit (ADR 0139).
          wakeUpLevel:
            opts.identity?.wakeUpLevel ??
            createWakeLevelReader({ scheduleUrl: () => urls.schedule }),
          // Rule terms per cycle (ADR 0127); both services start after identity.
          ruleContext:
            opts.identity?.ruleContext ?? createRuleContextReader({ budgetUrl: () => urls.budget }),
          signedTerms:
            opts.identity?.signedTerms ?? createSignedTermsReader({ rulesUrl: () => urls.rules }),
          publish: publishVia(own),
        };
        deps = withPublish;
      }
      if (name === "budget") {
        // Identity starts before budget, so its URL is known here (as in budget's main.ts).
        const stored = createBudgetSettingsReader({ identityUrl: urls.identity });
        const ingestReader = {
          get ingestUrl() {
            return urls.ingest;
          },
        };
        const withPublish: BudgetDeps = {
          ...deps,
          readSettings: opts.budget?.readSettings ?? stored,
          readRuleTerms:
            opts.budget?.readRuleTerms ??
            createRuleTermsReader({ identityUrl: () => urls.identity }),
          // Rules starts after budget; its URL is read per request.
          readWeekFaults:
            opts.budget?.readWeekFaults ?? createWeekFaultReader({ rulesUrl: () => urls.rules }),
          // Ingest starts after budget; its URL is read per request, as the booking reads it.
          readReceipt: opts.budget?.readReceipt ?? createReceiptReader(ingestReader),
          isReceiptRejected: opts.budget?.isReceiptRejected ?? createRejectionCheck(ingestReader),
          readReceiptState: opts.budget?.readReceiptState ?? createReceiptStateReader(ingestReader),
          publish: publishVia(opts.budget?.publish),
        };
        deps = withPublish;
      }
      if (name === "rules") {
        const withPublish: RulesDeps = {
          ...deps,
          // Identity starts before rules; its URL is read per request.
          readFaultSettings:
            opts.rules?.readFaultSettings ??
            createFaultSettingsReader({ identityUrl: () => urls.identity }),
          // The question about a routine fault; notify's URL is read per request.
          askReason:
            opts.rules?.askReason ??
            createFaultQuestionSender({
              notifyUrl: () => urls.notify,
              now: opts.rules?.now ?? opts.schedule?.now ?? (() => new Date()),
            }),
          // Evidence files are read by ai, under the user's consent; its URL is read per request.
          readEvidence:
            opts.rules?.readEvidence ??
            createAiEvidenceReader({
              aiUrl: () => urls.ai,
              warn: (msg, fields) =>
                console.warn(JSON.stringify({ level: "warn", msg, ...fields })),
            }),
          // The deployment master key when set. Otherwise a key of this process: the files are
          // held in memory, so nothing sealed outlives it.
          evidenceSealKey:
            opts.rules?.evidenceSealKey ??
            channelSecretKey(config.secretsMasterKey) ??
            randomBytes(32),
          readEvidenceSettings:
            opts.rules?.readEvidenceSettings ??
            createUserSettingsReaders({ identityUrl: () => urls.identity }).readEvidenceSettings,
          // A signed contract records the user's own values; budget's URL is read per request.
          readContractSettings:
            opts.rules?.readContractSettings ??
            createUserSettingsReaders({ identityUrl: () => urls.identity }).readContractSettings,
          applyPendingTerms:
            opts.rules?.applyPendingTerms ??
            createUserSettingsReaders({ identityUrl: () => urls.identity }).applyPendingTerms,
          readRuleTerms:
            opts.rules?.readRuleTerms ??
            createUserSettingsReaders({ identityUrl: () => urls.identity }).readRuleTerms,
          // Fault deadlines and weeks follow the user's time zone and first week day.
          readWeekCalendar:
            opts.rules?.readWeekCalendar ??
            createUserSettingsReaders({ identityUrl: () => urls.identity }).readWeekCalendar,
          readDefaultSavingsUnlock:
            opts.rules?.readDefaultSavingsUnlock ??
            createBudgetReaders({ budgetUrl: () => urls.budget }).readDefaultSavingsUnlock,
          readSignedCycleWeeks:
            opts.rules?.readSignedCycleWeeks ??
            createBudgetReaders({ budgetUrl: () => urls.budget }).readSignedCycleWeeks,
          // Budget checks the plan before a cycle is signed (ADR 0129).
          signingGate:
            opts.rules?.signingGate ?? createSigningGate({ budgetUrl: () => urls.budget }),
          publish: publishVia(opts.rules?.publish),
        };
        deps = withPublish;
      }
      if (name === "monitor") {
        const withPublish: MonitorServiceDeps = {
          ...deps,
          // Identity and schedule start before monitor; their URLs are read per request.
          readSettings:
            opts.monitor?.readSettings ?? createMonitorSettingsReader(() => urls.identity),
          readFocusSession:
            opts.monitor?.readFocusSession ?? createFocusSessionReader(() => urls.schedule),
          // Notify starts after monitor; its URL is read per message.
          sendUrgent: opts.monitor?.sendUrgent ?? createUrgentSender(() => urls.notify),
          readSessionOutcome:
            opts.monitor?.readSessionOutcome ?? createSessionOutcomeReader(() => urls.schedule),
          readSessionFaults:
            opts.monitor?.readSessionFaults ?? createSessionFaultsReader(() => urls.rules),
          readAccountStanding:
            opts.monitor?.readAccountStanding ??
            createAccountStandingReader(
              () => urls.identity,
              () => urls.rules,
            ),
          listMonitoredBlocks:
            opts.monitor?.listMonitoredBlocks ??
            createMonitoredBlocksReader({
              scheduleUrl: () => urls.schedule,
              listUserIds: createUserIdsReader(() => urls.identity),
              readSettings:
                opts.monitor?.readSettings ?? createMonitorSettingsReader(() => urls.identity),
            }),
          publish: publishVia(opts.monitor?.publish),
        };
        deps = withPublish;
      }
      if (name === "ai") {
        // The handover test behind `/model`; budget and rules URLs are read per request.
        deps = {
          ...createModelCheck({
            budgetUrl: () => urls.budget,
            rulesUrl: () => urls.rules,
            readSettings: opts.ai?.readSettings ?? createSettingsReader(() => urls.identity),
          }),
          // ai asks identity before it reads a photo or an evidence file; the URL is read per
          // request.
          hasWakePhotoConsent: (userId: string) => createAiWakeConsentReader(urls.identity)(userId),
          hasEvidenceConsent: (userId: string) =>
            createEvidenceConsentReader(urls.identity)(userId),
          ...deps,
        } as ServiceDeps;
      }
      if (name === "sync") {
        // Without a Google OAuth client, offline stand-ins connect both calendars, so nothing
        // leaves the machine. Apple always uses its stand-in here.
        const links = opts.sync?.links ?? new InMemoryLinkStore();
        const apple = opts.sync?.apple ?? new InMemoryAppleCredentialStore(config.sessionSecret);
        const chosenProviders = opts.sync?.chosenProviders ?? new InMemoryChosenProviders();
        const coordinator =
          opts.sync?.coordinator ??
          createDemoCalendar({
            links,
            apple,
            providers: {},
            chosen: [],
            chosenStore: chosenProviders,
            encryptionKey: config.sessionSecret,
          });
        const now = opts.sync?.now ?? (() => new Date());
        const env = opts.env ?? process.env;
        const google = googleCalendarClientFromEnv(env, config.uiLanguage, now);
        const consent = (kind: "google_sync" | "apple_calendar_sync") =>
          createConsentReader({ identityUrl: () => urls.identity, kind });
        const exporter = new SheetExportService({
          client: opts.sync?.sheets ?? createFakeSheetsClient(),
          store: new InMemorySheetExportStore(),
          accessToken: async (userId) =>
            (await links.get(userId, "sheets"))?.state === "ready" ? "offline" : null,
          folderId: async () => undefined,
          // Identity and schedule start before sync; their URLs are read per request.
          timetable: createTimetableSource({
            scheduleUrl: () => urls.schedule,
            identityUrl: () => urls.identity,
            now,
          }),
          history: createHistorySource(() => urls.budget),
          labels: sheetLabels(config.uiLanguage),
          now,
        });
        deps = {
          ...deps,
          exporter,
          calendar: { coordinator, now },
          chosenProviders,
          syncAuth: {
            store: links,
            webUrl: env.WEB_URL,
            google: google ?? createOfflineGoogle(env.WEB_URL),
            hasConsent: consent("google_sync"),
          },
          appleSetup: {
            fetch: opts.sync?.fetch ?? offlineCalDav,
            credentials: apple,
            hasConsent: consent("apple_calendar_sync"),
            now,
          },
        } as ServiceDeps;
      }
      if (name === "ingest") {
        const given = opts.ingest ?? {};
        const env = opts.env ?? process.env;
        const real = createRuntimeDeps({
          // Identity starts before ingest; its URL is read per request.
          identityUrl: () => urls.identity,
          budgetUrl: () => urls.budget,
          bankMail: given.bankMail ?? new MemoryBankMailStore(),
          addresses: given.addresses ?? new MemoryForwardingAddressStore(),
          forwarding: given.forwarding ?? new MemoryForwardingStore(),
          store: given.store ?? new MemoryIngestStore(),
          publish: publishVia(given.publish),
          secret: given.secret ?? env.INGEST_WEBHOOK_SECRET ?? randomUUID(),
          mailDomain: mailDomainOf(env.DOMAIN || "mywife.example"),
          verifyDkim: given.verifyDkim,
          now: given.now,
        });
        const ingestDeps: IngestDeps = { ...real, ...given, publish: real.publish };
        deps = { ...deps, ingest: ingestDeps } as ServiceDeps;
        ingestWiring = ingestDeps;
      }
      const app = await FACTORIES[name](config, deps);
      if (name === "rules") {
        // One scheduled rules job: the trial job, then the fault job (silent timeouts, deadlines).
        const rulesApp = app;
        trialJob = async (now) => {
          await rulesApp.runTrialJob?.(now);
          await rulesApp.runFaultJob?.(now);
        };
      }
      if (name === "schedule") scheduleApp = app as unknown as ScheduleApp;
      if (name === "schedule") actionItemJob = (app as unknown as ScheduleApp).runActionItemJob;
      if (name === "schedule") sessionJob = (app as unknown as ScheduleApp).runSessionJob;
      if (name === "schedule") sleepJob = (app as unknown as ScheduleApp).runSleepJob;
      if (name === "ai") {
        summaryJob = (app as unknown as { runSummaries: () => Promise<unknown> }).runSummaries;
        // Ingest starts before ai, so its URL and wiring are known here.
        templateReads = createTemplateReads({
          ingest: ingestWiring!,
          ingestUrl: urls.ingest,
          provider: opts.ai?.provider,
          log: app.log,
        });
      }
      if (name === "budget") budgetApp = app as unknown as BudgetApp;
      if (name === "notify") notifyApp = app as unknown as NotifyApp;
      if (name === "monitor") monitorApp = app as unknown as MonitorApp;
      apps.push(app);
      await app.listen({ host: "127.0.0.1", port: opts.ephemeralPorts ? 0 : servicePort(name) });
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : servicePort(name);
      urls[name] = `http://127.0.0.1:${port}`;
    }
  } catch (err) {
    await Promise.all(apps.map((a) => a.close()));
    throw err;
  }
  const monitoring = monitorApp!;
  return {
    urls,
    monitorJobs: monitoring,
    scheduleJobs: scheduleApp!,
    publish: deliver,
    runTrialJob: async (now) => {
      await trialJob?.(now);
    },
    runActionItemJob: async (now) => {
      await actionItemJob?.(now);
    },
    runNoticeRetries: async () => {
      await notifyApp?.runNoticeRetries();
    },
    markActionItemMessaged: async (userId, ref, at) => {
      if (!actionItemService) return false;
      actionItemClock = at;
      try {
        return await actionItemService.markMessaged(userId, ref);
      } finally {
        actionItemClock = undefined;
      }
    },
    runSessionJob: async (now) => {
      await sessionJob?.(now);
    },
    runSummaryJob: async () => {
      await summaryJob?.();
    },
    runSleepJob: async (now) => {
      await sleepJob?.(now);
    },
    runUnknownDeadlineJob: async (now) => {
      await budgetApp?.runUnknownDeadlines(now);
    },
    runCycleCloseJob: async (now) => {
      await budgetApp?.runDueCycleCloses(now);
    },
    runOwedEventRetryJob: async (now) => {
      await budgetApp?.runOwedEventRetry(now);
    },
    runGapCheck: async (now) => {
      await monitoring.runGapCheck(now);
    },
    runLateStartCheck: async (now) => {
      await monitoring.runLateStartCheck(now);
    },
    runUrgentJob: async (now) => {
      await monitoring.runUrgentJob(now);
    },
    stop: async () => {
      // Before the services close: a read in progress still asks ingest for the mail.
      await templateReads?.stop();
      await Promise.all(apps.map((a) => a.close()));
    },
  };
}

/** The part of the test-kit clock simulator the job needs. */
export interface JobClock {
  now(): Date;
  scheduleEvery(intervalMs: number, job: () => void | Promise<void>): number;
}

/** Runs the trial job on the shared clock; the job receives `now` from the simulator. */
export function mountTrialJob(runner: Runner, clock: JobClock, intervalMs: number): number {
  return clock.scheduleEvery(intervalMs, () => runner.runTrialJob(clock.now()));
}

/** Runs the session-end job on the shared clock; the job receives `now` from the simulator. */
export function mountSessionJob(runner: Runner, clock: JobClock, intervalMs: number): number {
  return clock.scheduleEvery(intervalMs, () => runner.runSessionJob(clock.now()));
}

/** Runs the heartbeat gap check on the shared clock; the job receives `now` from the simulator. */
export function mountGapCheckJob(runner: Runner, clock: JobClock, intervalMs: number): number {
  return clock.scheduleEvery(intervalMs, () => runner.runGapCheck(clock.now()));
}

/** Runs the three monitoring jobs on the shared clock. */
export function mountMonitorJobs(runner: Runner, clock: JobClock, intervalMs: number): number[] {
  return [
    mountGapCheckJob(runner, clock, intervalMs),
    clock.scheduleEvery(intervalMs, () => runner.runLateStartCheck(clock.now())),
    clock.scheduleEvery(intervalMs, () => runner.runUrgentJob(clock.now())),
  ];
}

/** Runs the bedtime reminder job on the shared clock; the job receives `now` from the simulator. */
export function mountSleepJob(runner: Runner, clock: JobClock, intervalMs: number): number {
  return clock.scheduleEvery(intervalMs, () => runner.runSleepJob(clock.now()));
}

/**
 * The part of notify's digest timer that retries refused messages and sends what quiet hours held.
 * A tick that finds the last one still running is skipped, so nothing is sent twice.
 */
export function mountNoticeTick(
  runner: Runner,
  clock: Pick<JobClock, "scheduleEvery">,
  intervalMs: number,
  onError: (err: unknown) => void,
): number {
  let running = false;
  return clock.scheduleEvery(intervalMs, async () => {
    if (running) return;
    running = true;
    await runner
      .runNoticeRetries()
      .catch(onError)
      .finally(() => (running = false));
  });
}

/**
 * Runs the budget tick of the deployed service on the shared clock: owed events and deferred
 * week closes are retried first, then the cycles whose end has passed are closed. A failure is
 * reported and the next tick runs as usual.
 */
export function mountBudgetTick(
  runner: Runner,
  clock: JobClock,
  intervalMs: number,
  onError: (err: unknown) => void,
): number {
  return clock.scheduleEvery(intervalMs, () =>
    runner
      .runOwedEventRetryJob(clock.now())
      .then(() => runner.runCycleCloseJob(clock.now()))
      .catch(onError),
  );
}
