import { servicePort, type AppConfig } from "@my-wife/config";
import {
  ListCustomCommandsResponseSchema,
  ListMemoriesResponseSchema,
  UpdateMemoryRequestSchema,
  UpdateMemoryResponseSchema,
  ListCommandDefinitionsResponseSchema,
  ListSystemCommandsResponseSchema,
  ChatMessageRequestSchema,
  ChatMessageResponseSchema,
  CommandSettingsSchema,
  CustomCommandInputSchema,
  type CommandSettings,
  type Locale,
  DegradedStatusSchema,
  RemarkRequestSchema,
  ReplaceCustomCommandRequestSchema,
  SaveLlmKeyRequestSchema,
  SwitchModelRequestSchema,
  SETTINGS,
  ChannelKindSchema,
  IsoDateTimeSchema,
} from "@my-wife/contracts";
import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import type { FastifyReply } from "fastify";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import { createCaptureBackends } from "./chat/capture-tools";
import { ChatService } from "./chat/chat-service";
import { TokenMeter } from "./usage";
import {
  CommandRegistryError,
  CommandService,
  createCapturePorts,
  createRulesPorts,
  createSummaryPorts,
  CustomCommandManager,
  BUILTIN_GROUPS,
  sampleCommands,
  type CapturePorts,
  type ControlPorts,
  type ModelSwitchOutcome,
  type RulesPorts,
  type SummaryPorts,
  type CustomCommandStore,
} from "./commands";
import {
  createBudgetClient,
  createNotifyClient,
  createRulesClient,
  createScheduleClient,
  createSummaryClient,
  type FaultSummary,
} from "./clients";
import {
  createEvidenceConsentReader,
  createEvidenceReadGate,
  DraftError,
  EVIDENCE_FAULT_TYPES,
  EvidenceReadError,
  EvidenceReadService,
  FakeEvidenceReadModel,
  FaultAnswerDraftService,
  loadEvidenceLimits,
  parseEvidenceFacts,
  type EvidenceLimits,
  type EvidenceFaultType,
  type EvidenceFacts,
  type EvidenceReadModel,
  type FaultSource,
} from "./evidence";
import { renderMessage } from "./i18n";
import {
  createKeyValidator,
  createModelCatalog,
  ProviderUnknownError,
  InMemoryLlmKeyStore,
  LlmKeyService,
  keyringFrom,
  SecretsUnavailableError,
  type KeyValidator,
  type ModelCatalog,
  type LlmKeyStore,
} from "./keys";
import { createModelSwitcher, type HandoverFact } from "./handover";
import { createProvider, type LlmProvider } from "./llm";
import {
  InMemoryConversationStore,
  SummaryService,
  type ConversationStore,
  loadSummaryJobConfig,
} from "./conversation";
import {
  InMemoryMemoryStore,
  loadMemoryLimits,
  loadSummaryMaxLength,
  MemoryService,
  type Embedder,
  type MemoryRecord,
  type MemoryStore,
} from "./memory";
import { RemarkService, type RemarkFacts } from "./remarks";
import {
  createLocaleReader,
  createSettingsReader,
  createSettingsWriter,
  createStrictSettingsReader,
} from "./settings";
import { InMemoryAuditLog, ToolExecutor, type AuditLog, type ToolBackends } from "./tools";
import {
  createVisionModel,
  createWakeConsentReader,
  InMemoryChallengeStore,
  InMemoryFailedPhotoStore,
  SMALLEST_IMAGE_LIMIT_BASE64,
  WakeError,
  WakeService,
  type ChallengeStore,
  type FailedPhotoStore,
  type VisionModel,
} from "./wake";
import { createUploadBudget, EVIDENCE_WAIT_MS, WAKE_PHOTO_WAIT_MS } from "./upload-budget";

export const SERVICE_NAME = "ai";

declare module "fastify" {
  interface FastifyInstance {
    /** Internal access to the key service; `resolve` returns a decrypted key and must never reach a response. */
    llmKeys: LlmKeyService;
    /** One run of the conversation summary job, for the timers of the entry points. */
    runSummaries(): Promise<number>;
    /** The wake photo flow, for the event and timer wiring of the deployed service. */
    wakePhotos: WakeService;
    faultSource: FaultSource;
    /** Wraps a model used outside `createApp` so that it shares the daily token count and cap. */
    meterProvider: (provider: LlmProvider) => LlmProvider;
  }
}
const EVIDENCE_STATUS = {
  consent_required: 403,
  consent_unchecked: 403,
  empty_file: 400,
  key_unusable: 409,
  reading_failed: 502,
  reading_timeout: 504,
  token_cap: 429,
} as const;
const DRAFT_STATUS = { not_found: 404, fault_final: 409 } as const;
/** How many newest faults are searched for the one to draft an answer for. */
const FAULT_LOOKUP_LIMIT = 100;

export interface AiDeps extends ServiceDeps {
  provider?: LlmProvider;
  /** Second model for failover; none until a fallback key has a real adapter. */
  fallbackProvider?: LlmProvider;
  /** Whether the user has a model for `fallbackProvider`; true by default. */
  hasFallback?: (userId: string) => Promise<boolean>;
  /** HTTP of the quick-capture tools; the global `fetch` by default. */
  fetchFn?: typeof fetch;
  publish?: (event: {
    name:
      | "ai.message_sent"
      | "memory.created"
      | "memory.updated"
      | "memory.deleted"
      | "persona.updated"
      | "ai.photo_graded"
      | "llm_key.saved"
      | "llm_key.invalid"
      | "ai.handover_passed"
      | "ai.handover_failed"
      | "ai.model_changed"
      | "ai.degraded_entered"
      | "ai.degraded_exited"
      | "ai.token_cap_reached"
      | "command.executed"
      | "command.refused";
    /** The owner, where the payload does not name one; needed for the event envelope. */
    userId?: string;
    payload: unknown;
  }) => Promise<void>;
  memoryStore?: MemoryStore;
  /** Embeddings for semantic recall; none by default, the user's own in the deployed service. */
  embedder?: Embedder;
  conversationStore?: ConversationStore;
  /** Where tool calls are audited; in memory by default. */
  auditLog?: AuditLog;
  /** Effective user settings (identity `GET /settings`); defaults to an HTTP reader. */
  readSettings?: (userId: string) => Promise<Record<string, unknown>>;
  /** The user's profile language (identity `GET /profile/locale`); null when unknown. */
  readLocale?: (userId: string) => Promise<Locale | null>;
  challengeStore?: ChallengeStore;
  /** Encrypted failing wake photos kept until the appeal window ends; in memory for now. */
  failedPhotoStore?: FailedPhotoStore;
  /** Vision model for wake photos; fake by default, the user's own in the deployed service. */
  visionModel?: VisionModel;
  /** Whether the user's key has a vision-capable model (see `pickVisionModel`); defaults to yes. */
  hasVisionModel?: (userId: string) => Promise<boolean>;
  /** Whether the user gave the `wake_photo` consent; asked of identity by default. */
  hasWakePhotoConsent?: (userId: string) => Promise<boolean>;
  /** How long a wake photo waits for room in memory before it is refused; shortened by tests. */
  wakePhotoWaitMs?: number;
  /** The same for an evidence file. */
  evidenceWaitMs?: number;
  /** The user's newest faults, asked before an evidence read over the token cap; `rules` by default. */
  latestFaults?: (userId: string) => Promise<readonly FaultSummary[]>;
  /** Bounds the evidence reads over the token cap; read from the environment by default. */
  evidenceLimits?: EvidenceLimits;
  /** Vision model that reads evidence files into facts; fake by default, real in main.ts. */
  evidenceModel?: EvidenceReadModel;
  /** Whether the user gave the `evidence` consent; asked of identity by default. */
  hasEvidenceConsent?: (userId: string) => Promise<boolean>;
  /** Read-only view of the user's faults for `draft_fault_answer`; the rules routes by default. */
  faultSource?: FaultSource;
  /** Encrypted storage for user LLM keys; in memory until the database lands. */
  keyStore?: LlmKeyStore;
  /** Decides whether a provider accepts a key; offline shape check by default. */
  keyValidator?: KeyValidator;
  /** Lists the models a key may use (also the test call of a saved key); real HTTP by default. */
  modelCatalog?: ModelCatalog;
  /**
   * The code-computed facts the handover questions are graded against, from the user's current
   * data. Without any, no model is enabled; `createModelCheck` builds the real ones.
   */
  handoverFacts?: (userId: string) => Promise<HandoverFact[]>;
  /** Builds the candidate provider for a handover test; none by default, so nothing switches. */
  providerFor?: (candidate: { provider: string; model: string; apiKey: string }) => LlmProvider;
  /** Log destination, for tests that scan logs. */
  logStream?: Writable;
  now?: () => Date;
  /** Longest accepted conversation summary; defaults to `AI_SUMMARY_MAX_LENGTH`. */
  summaryMaxLength?: number;
  /** Longest transcript of one summary call; defaults to `AI_SUMMARY_BATCH_CHARS`. */
  summaryBatchMaxChars?: number;
  memoryLimits?: { maxFactLength: number; maxPerTurn: number };
  /** Targets of the control commands (/lang, /strict, ...); none are wired yet. */
  commandPorts?: ControlPorts;
  /** Per-user command overrides and custom commands; defaults to the settings keys in identity. */
  commandStore?: Pick<CustomCommandStore, "load" | "save">;
  /** Writes one setting through identity; defaults to `PUT /settings`. */
  writeSetting?: (userId: string, key: string, value: unknown) => Promise<void>;
  /** Gives a user with no stored commands the canvas sample `/hop` once per process. */
  seedSampleCommands?: boolean;
  /** Targets of /task, /spend, /remember and /forget; defaults to the budget and schedule REST routes. */
  capturePorts?: CapturePorts;
  /** Read routes of /summary, /today, /week and /budget; defaults to the schedule, budget and rules REST routes. */
  summaryPorts?: SummaryPorts;
  /** Rules routes of /reason; defaults to the rules REST routes. */
  rulesPorts?: RulesPorts;
  /** Stores a web chat entry in the notify thread; defaults to notify `POST /thread/entries`. */
  recordThreadEntry?: (userId: string, entry: unknown) => Promise<void>;
  /** REST wrappers of the quick-capture tools; the budget and schedule routes by default. */
  toolBackends?: ToolBackends;
}

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: AiDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
    logStream: deps.logStream,
  });
  const publish = deps.publish ?? (async () => {});
  const identityUrl = process.env.IDENTITY_URL ?? `http://localhost:${servicePort("identity")}`;
  const readSettings = deps.readSettings ?? createSettingsReader(identityUrl);
  const readLocale = deps.readLocale ?? createLocaleReader(identityUrl);
  /** The user's own language; any failure falls back to the deployment default. */
  const localeOf = async (userId: string): Promise<Locale> =>
    (await readLocale(userId).catch(() => null)) ?? config.uiLanguage;
  const memoryStore = deps.memoryStore ?? new InMemoryMemoryStore();
  const conversations = deps.conversationStore ?? new InMemoryConversationStore();
  const provider = deps.provider ?? createProvider();
  // One count for every model call, against the user's `ai.daily_token_cap`.
  const usage = new TokenMeter({
    readSettings,
    publish,
    now: deps.now,
    warn: (fields, message) => app.log.warn(fields, message),
  });
  const memory = new MemoryService({
    store: memoryStore,
    embedder: deps.embedder && usage.meterEmbedder(deps.embedder),
    now: deps.now,
    warn: (fields, message) => app.log.warn(fields, message),
    publish,
    topK: async (userId) => {
      const values = await readSettings(userId);
      const parsed = SETTINGS["ai.memory_retrieval_top_k"].schema.safeParse(
        values["ai.memory_retrieval_top_k"],
      );
      return parsed.success ? parsed.data : SETTINGS["ai.memory_retrieval_top_k"].default;
    },
    ...(deps.memoryLimits ?? loadMemoryLimits()),
  });
  app.decorate("meterProvider", (inner: LlmProvider) => usage.meter(inner));
  const recordUsage = (userId: string, tokens: number) => usage.record(userId, tokens);
  const budgetUrl = process.env.BUDGET_URL ?? `http://localhost:${servicePort("budget")}`;
  const scheduleUrl = process.env.SCHEDULE_URL ?? `http://localhost:${servicePort("schedule")}`;
  const captureBackends = createCaptureBackends({
    budget: createBudgetClient(budgetUrl, deps.fetchFn),
    schedule: createScheduleClient(scheduleUrl, deps.fetchFn),
    now: deps.now ?? (() => new Date()),
    timeZone: async (userId) => {
      const def = SETTINGS["calendar.time_zone"];
      const values = await readSettings(userId).catch(() => ({}) as Record<string, unknown>);
      const parsed = def.schema.safeParse(values["calendar.time_zone"]);
      return parsed.success ? parsed.data : def.default;
    },
  });
  const chat = new ChatService({
    usage,
    provider,
    publish,
    memory,
    conversations,
    fallback: deps.fallbackProvider,
    hasFallback: deps.hasFallback,
    tools: new ToolExecutor({
      audit: deps.auditLog ?? new InMemoryAuditLog(),
      warn: (fields, message) => app.log.warn(fields, message),
      backends: deps.toolBackends ?? captureBackends,
      now: deps.now ?? (() => new Date()),
    }),
    now: deps.now,
    readSettings,
    warn: (fields, message) => app.log.warn(fields, message),
  });
  const ring = keyringFrom(config);
  const modelCatalog = deps.modelCatalog ?? createModelCatalog();
  const keys = new LlmKeyService({
    store: deps.keyStore ?? new InMemoryLlmKeyStore(),
    catalog: modelCatalog,
    ring,
    publish,
    ...(deps.now ? { now: deps.now } : {}),
  });
  // The one place a model is enabled: `/model <name>` (and the internal route) go through it.
  const switchModel = createModelSwitcher({
    keys,
    validator: deps.keyValidator ?? createKeyValidator(),
    readSettings,
    handoverFacts: deps.handoverFacts,
    // The test the user asked for is counted but never refused (docs/decisions.md).
    providerFor:
      deps.providerFor &&
      ((candidate) => usage.meter(deps.providerFor!(candidate), { enforce: false })),
    locale: config.uiLanguage,
    publish,
  });
  // Without a stored key `currentModel` is empty and the list has nothing to show.
  const storedKey = (userId: string) => keys.resolve(userId, "primary").catch(() => null);
  const modelSwitchPort = async (userId: string, model: string): Promise<ModelSwitchOutcome> => {
    try {
      const key = await keys.resolve(userId, "primary");
      if (!key) return { state: "no_key" };
      const offered = await modelCatalog
        .listModels(key.provider, key.apiKey)
        .catch((): string[] => []);
      if (!offered.includes(model)) return { state: "unknown_model" };
      const outcome = await switchModel(userId, {
        provider: key.provider,
        model,
        role: "primary",
        apiKey: key.apiKey,
      });
      if (outcome.kind === "not_ready" || outcome.kind === "provider_unavailable")
        return { state: "not_ready" };
      if (outcome.kind === "key_invalid") return { state: "key_invalid" };
      if (outcome.result.state === "passed") {
        chat.resetFailover(userId);
        return { state: "passed" };
      }
      return {
        state: "failed",
        passRatio: outcome.result.passRatio,
        failedQuestions: outcome.result.failedQuestions,
      };
    } catch (error) {
      if (error instanceof SecretsUnavailableError) return { state: "unavailable" };
      throw error;
    }
  };
  const modelPorts = {
    currentModel: async (userId: string) => (await storedKey(userId))?.model ?? "",
    listModels: async (userId: string) => {
      const key = await storedKey(userId);
      if (!key) return [];
      return modelCatalog.listModels(key.provider, key.apiKey).catch((): string[] => []);
    },
    switchModel: modelSwitchPort,
  };
  const now = deps.now ?? (() => new Date());
  const writeSetting = deps.writeSetting ?? createSettingsWriter(identityUrl);
  const seeded = new Set<string>();
  // Strict: a failed read must throw so load and save never treat it as "nothing stored".
  const readCommandValues = deps.readSettings ?? createStrictSettingsReader(identityUrl);
  const readCommandSettings = async (userId: string): Promise<CommandSettings> => {
    const values = await readCommandValues(userId);
    return CommandSettingsSchema.parse({
      overrides: values["commands.overrides"] ?? SETTINGS["commands.overrides"].default,
      custom: values["commands.custom"] ?? SETTINGS["commands.custom"].default,
    });
  };
  const commandStore = deps.commandStore ?? {
    load: async (userId: string) => {
      const stored = await readCommandSettings(userId);
      if (!deps.seedSampleCommands || seeded.has(userId)) return stored;
      seeded.add(userId);
      if (stored.custom.length > 0 || stored.overrides.length > 0) return stored;
      const custom = sampleCommands();
      await writeSetting(userId, "commands.custom", custom);
      return { ...stored, custom };
    },
    // One write per key that changed, so an edit of one own command is one call.
    save: async (userId: string, settings: CommandSettings) => {
      const before = await readCommandSettings(userId);
      if (JSON.stringify(before.custom) !== JSON.stringify(settings.custom))
        await writeSetting(userId, "commands.custom", settings.custom);
      if (JSON.stringify(before.overrides) !== JSON.stringify(settings.overrides))
        await writeSetting(userId, "commands.overrides", settings.overrides);
    },
  };
  const unavailable = async (): Promise<never> => {
    throw new Error("control port unavailable");
  };
  const rulesUrl = process.env.RULES_URL ?? `http://localhost:${servicePort("rules")}`;
  const notifyUrl = process.env.NOTIFY_URL ?? `http://localhost:${servicePort("notify")}`;
  const recordThreadEntry =
    deps.recordThreadEntry ?? createNotifyClient(notifyUrl).recordThreadEntry;
  const commands = new CommandService({
    ports: deps.commandPorts ?? {
      setLocale: unavailable,
      setStrictness: unavailable,
      setQuiet: unavailable,
      resetConversation: unavailable,
      stop: unavailable,
      skins: unavailable,
      setSkin: unavailable,
      ...modelPorts,
      usage: unavailable,
      status: unavailable,
    },
    capture:
      deps.capturePorts ??
      createCapturePorts({
        budget: createBudgetClient(budgetUrl),
        schedule: createScheduleClient(scheduleUrl),
        memory,
        readSettings,
      }),
    summary:
      deps.summaryPorts ??
      createSummaryPorts({
        client: createSummaryClient({
          budget: budgetUrl,
          schedule: scheduleUrl,
          rules: rulesUrl,
        }),
        readSettings,
      }),
    rules: deps.rulesPorts ?? createRulesPorts(createRulesClient(rulesUrl)),
    now: deps.now,
    loadCommandSettings: commandStore.load,
    readSettings,
    publish,
    runPrompt: async (userId, req) =>
      (await chat.handleCommandPrompt(req.command, req.text, req.locale, userId)).reply,
  });
  const customCommands = new CustomCommandManager({
    ...commandStore,
    maxCustom: async (userId) => {
      const def = SETTINGS["chat.max_custom_commands"];
      const parsed = def.schema.safeParse((await readSettings(userId))["chat.max_custom_commands"]);
      return parsed.success ? parsed.data : def.default;
    },
  });
  const remarks = new RemarkService({
    provider: usage.meter(provider, { enforce: false }),
    isOverCap: (userId) => usage.overCap(userId),
    readSettings,
    now,
    isDegraded: (userId) => chat.statusOf(userId).degraded,
    warn: (fields, message) => app.log.warn(fields, message),
  });
  // Companion panel remark: the web sends code-computed facts; the text is number-checked.
  app.post("/remarks", async (req, reply) => {
    const body = RemarkRequestSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ ok: false, error: "invalid_request" });
    const locale = body.data.locale ?? config.uiLanguage;
    const data = await remarks.remark({
      userId: userOf(req.headers["x-user-id"]),
      screen: body.data.screen,
      facts: body.data.facts as RemarkFacts,
      locale,
    });
    return { ok: true, data };
  });
  const summaries = new SummaryService({
    conversations,
    memories: memoryStore,
    provider: usage.meter(provider),
    publish,
    readSettings,
    maxLength: deps.summaryMaxLength ?? loadSummaryMaxLength(),
    batchMaxChars: deps.summaryBatchMaxChars ?? loadSummaryJobConfig().batchMaxChars,
    retryAfterMs: loadSummaryJobConfig().retryAfterMs,
    locale: config.uiLanguage,
    warn: (fields, message) => app.log.warn(fields, message),
  });
  // Periodic job: summarises long conversations and compacts the old turns. The container entry
  // point and the dev runner call it on a timer.
  app.decorate("runSummaries", () => summaries.run(now()));
  app.post("/jobs/summaries", async () => ({
    ok: true,
    data: { summarised: await summaries.run(now()) },
  }));
  const memoryStatus = { blank: 400, too_long: 400, duplicate: 409, not_found: 404 } as const;
  const memoryError = (reply: FastifyReply, code: keyof typeof memoryStatus) =>
    reply.code(memoryStatus[code]).send({ ok: false, error: { code: `ai.memory_${code}` } });
  const toMemory = (r: MemoryRecord) => ({
    id: r.id,
    fact: r.fact,
    source: r.source as "user_answer" | "tool_call" | "user_edit",
    createdAt: r.createdAt.toISOString(),
  });
  // The memory editor: confirmed facts only; proposals and summaries are never shown.
  app.get("/memories", async (req) =>
    ListMemoriesResponseSchema.parse({
      ok: true,
      data: {
        memories: (await memory.listConfirmed(userOf(req.headers["x-user-id"]))).map(toMemory),
        limits: { maxFactLength: memory.maxFactLength },
      },
    }),
  );
  app.put<{ Params: { id: string } }>("/memories/:id", async (req, reply) => {
    const parsed = UpdateMemoryRequestSchema.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: { code: "ai.invalid_request" } });
    const result = await memory.edit(
      userOf(req.headers["x-user-id"]),
      req.params.id,
      parsed.data.fact,
    );
    return result.ok
      ? UpdateMemoryResponseSchema.parse({ ok: true, data: { memory: toMemory(result.memory) } })
      : memoryError(reply, result.code);
  });
  app.delete<{ Params: { id: string } }>("/memories/:id", async (req, reply) => {
    const deleted = await memory.delete(userOf(req.headers["x-user-id"]), req.params.id);
    return deleted ? { ok: true, data: {} } : memoryError(reply, "not_found");
  });
  const userOf = (header: unknown) =>
    typeof header === "string" && header !== "" ? header : "local";
  const wake = new WakeService({
    failedPhotos: deps.failedPhotoStore ?? new InMemoryFailedPhotoStore(),
    ring,
    store: deps.challengeStore ?? new InMemoryChallengeStore(),
    vision: deps.visionModel ?? createVisionModel(),
    recordUsage,
    publish,
    readSettings,
    hasConsent: deps.hasWakePhotoConsent ?? createWakeConsentReader(identityUrl),
    ...(deps.hasVisionModel ? { hasVision: deps.hasVisionModel } : {}),
    warn: (fields, message) => app.log.warn(fields, message),
  });
  app.decorate("wakePhotos", wake);
  const WAKE_STATUS = {
    consent_required: 403,
    consent_unavailable: 503,
    not_found: 404,
    expired: 410,
    already_graded: 409,
    empty_image: 400,
    key_unusable: 409,
    grading_failed: 502,
    photo_too_large: 413,
  } as const;
  app.post("/wake/challenges", async (req, reply) => {
    try {
      const user = userOf(req.headers["x-user-id"]);
      if (!(await wake.visionAvailable(user)) || (await usage.overCap(user))) {
        // No vision-capable model, or the daily token cap is reached: a button plus a quick question, no photo.
        const q = (key: string) => renderMessage({ key, params: {} }, config.uiLanguage);
        return reply.code(201).send({
          ok: true,
          data: {
            method: "button",
            text: q("ai.wake.button_only"),
            quickQuestion: q("ai.wake.quick_question"),
          },
        });
      }
      const asked = (req.body as { acceptUntil?: unknown } | null)?.acceptUntil;
      const until = IsoDateTimeSchema.safeParse(asked);
      const c = await wake.createChallenge(
        user,
        now(),
        until.success ? new Date(until.data) : undefined,
      );
      const ref = { key: c.messageKey, params: c.params };
      return reply.code(201).send({
        ok: true,
        data: {
          challengeId: c.id,
          method: "photo",
          message: ref,
          text: renderMessage(ref, config.uiLanguage),
          expiresAt: c.expiresAt.toISOString(),
        },
      });
    } catch (error) {
      if (error instanceof WakeError)
        return reply.code(WAKE_STATUS[error.code]).send({ ok: false, error: error.code });
      throw error;
    }
  });
  const uploads = createUploadBudget();
  // The body holds a photo: it is never logged, stored or echoed.
  app.post<{ Params: { id: string } }>(
    "/wake/challenges/:id/photo",
    uploads.route({
      maxWaitMs: deps.wakePhotoWaitMs ?? WAKE_PHOTO_WAIT_MS,
      tooLarge: "photo_too_large",
      wake: true,
      aloneAbove: SMALLEST_IMAGE_LIMIT_BASE64,
    }),
    async (req, reply) => {
      const body = req.body as { imageBase64?: unknown; sentAt?: unknown } | null;
      if (typeof body?.imageBase64 !== "string")
        return reply.code(400).send({ ok: false, error: "invalid_request" });
      // The platform time of the chat message, from notify; the gateway keeps browsers off /ai/wake.
      const sentAt = IsoDateTimeSchema.safeParse(body.sentAt);
      // From here the room is given back when grading ends, not when the caller goes away.
      const room = uploads.start(req);
      try {
        const image = Buffer.from(body.imageBase64, "base64");
        // Only the bytes are held while the model answers.
        body.imageBase64 = undefined;
        room.decoded();
        const outcome = await wake.submitPhoto(
          userOf(req.headers["x-user-id"]),
          req.params.id,
          image,
          now(),
          sentAt.success ? new Date(sentAt.data) : undefined,
        );
        const hint = (
          { retake: "ai.wake.retake", button_check_in: "ai.wake.button_check_in" } as Record<
            string,
            string
          >
        )[outcome.next];
        return {
          ok: true,
          data: {
            ...outcome,
            ...(hint ? { text: renderMessage({ key: hint, params: {} }, config.uiLanguage) } : {}),
          },
        };
      } catch (error) {
        if (error instanceof WakeError) {
          const grade = error.grade ? { grade: error.grade } : {};
          return reply
            .code(WAKE_STATUS[error.code])
            .send({ ok: false, error: error.code, ...grade });
        }
        throw error;
      } finally {
        room.release();
      }
    },
  );
  const rulesForFaults = createRulesClient(rulesUrl);
  const latestFaults =
    deps.latestFaults ??
    ((userId: string) => rulesForFaults.latestFaults(userId, FAULT_LOOKUP_LIMIT));
  const evidence = new EvidenceReadService({
    model: deps.evidenceModel ?? new FakeEvidenceReadModel(),
    mayRead: createEvidenceReadGate({
      isOverCap: (userId) => usage.overCap(userId),
      faults: latestFaults,
      limits: deps.evidenceLimits ?? loadEvidenceLimits(),
      warn: (fields, message) => app.log.warn(fields, message),
    }),
    recordUsage,
    hasConsent: deps.hasEvidenceConsent ?? createEvidenceConsentReader(identityUrl),
    warn: (fields, message) => app.log.warn(fields, message),
  });
  const faultSource: FaultSource = deps.faultSource ?? {
    get: async (userId, faultId) =>
      (await rulesForFaults.latestFaults(userId, FAULT_LOOKUP_LIMIT)).find(
        (f) => f.id === faultId,
      ) ?? null,
  };
  app.decorate("faultSource", faultSource);
  const faultDrafts = new FaultAnswerDraftService({
    provider: usage.meter(provider),
    locale: config.uiLanguage,
    faults: faultSource,
  });
  // The body holds an evidence file: it is never logged, stored or echoed. The reply is a
  // proposal of facts; `rules` decides the outcome.
  const evidenceUpload = uploads.route({
    maxWaitMs: deps.evidenceWaitMs ?? EVIDENCE_WAIT_MS,
    tooLarge: "file_too_large",
  });
  app.post("/evidence/read", evidenceUpload, async (req, reply) => {
    const body = req.body as {
      faultId?: unknown;
      faultType?: unknown;
      mimeType?: unknown;
      fileBase64?: unknown;
    };
    if (
      !(EVIDENCE_FAULT_TYPES as readonly unknown[]).includes(body?.faultType) ||
      typeof body.mimeType !== "string" ||
      typeof body.fileBase64 !== "string"
    )
      return reply.code(400).send({ ok: false, error: "invalid_request" });
    // From here the room is given back when reading ends, not when the caller goes away.
    const room = uploads.start(req);
    try {
      const file = Buffer.from(body.fileBase64, "base64");
      // Only the bytes are held while the model answers.
      body.fileBase64 = undefined;
      room.decoded();
      const data = await evidence.read(
        userOf(req.headers["x-user-id"]),
        file,
        body.mimeType,
        body.faultType as EvidenceFaultType,
        typeof body.faultId === "string" ? body.faultId : undefined,
      );
      return { ok: true, data };
    } catch (error) {
      if (error instanceof EvidenceReadError)
        return reply.code(EVIDENCE_STATUS[error.code]).send({ ok: false, error: error.code });
      throw error;
    } finally {
      room.release();
    }
  });
  // `draft_fault_answer`: a reason text the user edits and sends on the fault's card. Nothing is
  // written here.
  app.post<{ Params: { id: string } }>("/faults/:id/draft-answer", async (req, reply) => {
    const body = (req.body ?? {}) as { evidenceFacts?: unknown };
    const facts = (Array.isArray(body.evidenceFacts) ? body.evidenceFacts : [])
      .map(parseEvidenceFacts)
      .filter((f): f is EvidenceFacts => f !== null);
    try {
      const data = await faultDrafts.draft(userOf(req.headers["x-user-id"]), req.params.id, facts);
      return { ok: true, data };
    } catch (error) {
      if (error instanceof DraftError)
        return reply.code(DRAFT_STATUS[error.code]).send({ ok: false, error: error.code });
      throw error;
    }
  });
  // Periodic job: deletes failing photos whose appeal window has ended.
  app.post("/jobs/wake-photos", async () => ({
    ok: true,
    data: { deleted: await wake.purgeExpired(now()) },
  }));
  // Links a kept failing photo to its fault; the photo is deleted when that fault is final.
  app.put<{ Params: { id: string } }>("/wake/challenges/:id/fault", async (req, reply) => {
    const faultId = (req.body as { faultId?: unknown } | null)?.faultId;
    if (typeof faultId !== "string" || faultId === "")
      return reply.code(400).send({ ok: false, error: "invalid_request" });
    return {
      ok: true,
      data: {
        linked: await wake.linkFault(userOf(req.headers["x-user-id"]), req.params.id, faultId),
      },
    };
  });
  // The fault is final (`fault.final`): delete its failing photos.
  app.post<{ Params: { faultId: string } }>("/wake/faults/:faultId/final", async (req) => ({
    ok: true,
    data: {
      deleted: await wake.faultFinal(userOf(req.headers["x-user-id"]), req.params.faultId),
    },
  }));
  // The `wake_photo` consent was revoked: delete every kept photo at once.
  app.delete("/wake/photos", async (req) => ({
    ok: true,
    data: { deleted: await wake.deleteAllFor(userOf(req.headers["x-user-id"])) },
  }));
  app.decorate("llmKeys", keys);
  // Key routes answer with the key view only; the secret is never echoed, stored in the clear or logged.
  // Every refusal is `{ code }`, including what Fastify rejects before the handler runs. Only the
  // error name is logged: a parser or store message may quote the key.
  app.post(
    "/keys",
    {
      errorHandler: (error, req, reply) => {
        const refuse = (status: number, code: string) =>
          reply.code(status).send({ ok: false, error: { code } });
        if (error instanceof ProviderUnknownError) return refuse(422, "ai.provider_unknown");
        if (error instanceof SecretsUnavailableError) return refuse(503, "ai.secrets_unavailable");
        const status = (error as { statusCode?: number }).statusCode;
        if (status !== undefined && status >= 400 && status < 500)
          return refuse(status, "ai.invalid_request");
        req.log.error({ errorName: (error as Error).name }, "key save failed");
        return refuse(500, "ai.key_save_failed");
      },
    },
    async (req, reply) => {
      const parsed = SaveLlmKeyRequestSchema.safeParse(req.body);
      if (!parsed.success)
        return reply.code(400).send({ ok: false, error: { code: "ai.invalid_request" } });
      const saved = await keys.save(userOf(req.headers["x-user-id"]), parsed.data);
      chat.resetFailover(userOf(req.headers["x-user-id"]));
      return { ok: true, data: saved };
    },
  );
  // Test call of the stored key; it also refreshes the stored model list.
  app.post(
    "/keys/test",
    {
      errorHandler: (error, req, reply) => {
        const refuse = (status: number, code: string) =>
          reply.code(status).send({ ok: false, error: { code } });
        if (error instanceof SecretsUnavailableError) return refuse(503, "ai.secrets_unavailable");
        const status = (error as { statusCode?: number }).statusCode;
        if (status !== undefined && status >= 400 && status < 500)
          return refuse(status, "ai.invalid_request");
        req.log.error({ errorName: (error as Error).name }, "key test failed");
        return refuse(500, "ai.key_test_failed");
      },
    },
    async (req, reply) => {
      const tested = await keys.test(userOf(req.headers["x-user-id"]));
      if (!tested) return reply.code(404).send({ ok: false, error: { code: "ai.key_not_found" } });
      const { key, models, fetchedAt } = tested;
      return { ok: true, data: { key, models, fetchedAt } };
    },
  );
  // The stored list of the primary key with its fetch time; no provider is called.
  app.get("/models", async (req) => ({
    ok: true,
    data: await keys.models(userOf(req.headers["x-user-id"])),
  }));
  // Switching a model: the candidate must pass the handover test before its key replaces the
  // active one. A failed test leaves the old model active. The key is never echoed or logged.
  app.post("/models/switch", async (req, reply) => {
    const parsed = SwitchModelRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_request" });
    const header = req.headers["x-user-id"];
    if (typeof header !== "string" || header === "")
      return reply.code(401).send({ ok: false, error: "unauthorized" });
    try {
      const outcome = await switchModel(header, parsed.data);
      if (outcome.kind === "provider_unavailable")
        return reply.code(503).send({ ok: false, error: "provider_unavailable" });
      if (outcome.kind === "not_ready")
        return reply.code(409).send({ ok: false, error: "not_ready" });
      if (outcome.kind === "key_invalid")
        return reply.code(422).send({ ok: false, error: "key_invalid" });
      if (outcome.result.state === "passed") chat.resetFailover(header);
      return { ok: true, data: outcome.result };
    } catch (error) {
      if (error instanceof SecretsUnavailableError)
        return reply.code(503).send({ ok: false, error: "secrets_unavailable" });
      throw error;
    }
  });
  const KEYS_DEFAULT_PAGE = 50;
  const KEYS_MAX_PAGE = 100;
  const KEYS_CURSOR_PATTERN = /^key_[0-9a-zA-Z-]+$/;
  // Ordered by key id, keyset-paginated; `nextCursor` is opaque and null on the last page.
  // Only the key view is returned, never key material.
  app.get("/keys", async (req, reply) => {
    const query = req.query as { limit?: string; cursor?: string };
    let limit = KEYS_DEFAULT_PAGE;
    if (query.limit !== undefined) {
      if (!/^\d+$/.test(query.limit) || Number(query.limit) < 1)
        return reply.code(400).send({ ok: false, error: "invalid_limit" });
      limit = Math.min(Number(query.limit), KEYS_MAX_PAGE);
    }
    let after: string | null = null;
    if (query.cursor !== undefined && query.cursor !== "") {
      after = Buffer.from(query.cursor, "base64url").toString("utf8");
      if (!KEYS_CURSOR_PATTERN.test(after))
        return reply.code(400).send({ ok: false, error: "invalid_cursor" });
    }
    const page = await keys.listPage(userOf(req.headers["x-user-id"]), limit, after);
    const nextCursor = page.next === null ? null : Buffer.from(page.next).toString("base64url");
    return { ok: true, data: { keys: page.keys, nextCursor } };
  });
  app.delete<{ Params: { id: string } }>("/keys/:id", async (req, reply) => {
    const removed = await keys.remove(userOf(req.headers["x-user-id"]), req.params.id);
    return removed
      ? { ok: true, data: {} }
      : reply.code(404).send({ ok: false, error: "not_found" });
  });
  // Banner signal for the web: true when no model answers. Rules, buttons and the inbox live in
  // other services and keep working.
  app.get("/status/degraded", async (req) => {
    const state = chat.statusOf(userOf(req.headers["x-user-id"]));
    return {
      ok: true,
      data: DegradedStatusSchema.parse({
        degraded: state.degraded,
        reason: state.degraded ? state.reason : null,
      }),
    };
  });
  const commandError = (
    error: unknown,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) => {
    if (error instanceof CommandRegistryError)
      return reply.code(422).send({ ok: false, error: error.code });
    throw error;
  };
  // Management of custom commands: create, try (validate only), delete and list.
  app.get("/commands/custom", async (req) =>
    ListCustomCommandsResponseSchema.parse({
      ok: true,
      data: { custom: (await commandStore.load(userOf(req.headers["x-user-id"]))).custom },
    }),
  );
  for (const [url, mode] of [
    ["/commands/custom", "create"],
    ["/commands/custom/try", "tryOut"],
  ] as const)
    app.post(url, async (req, reply) => {
      const parsed = CustomCommandInputSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_request" });
      try {
        await customCommands[mode](userOf(req.headers["x-user-id"]), parsed.data);
        return reply.code(mode === "create" ? 201 : 200).send({ ok: true, data: {} });
      } catch (error) {
        return commandError(error, reply);
      }
    });
  // Replaces one own command in one save: edit, switch on or off, rename.
  app.put<{ Params: { name: string } }>("/commands/custom/:name", async (req, reply) => {
    const parsed = ReplaceCustomCommandRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_request" });
    try {
      await customCommands.replace(userOf(req.headers["x-user-id"]), req.params.name, parsed.data);
      return { ok: true, data: {} };
    } catch (error) {
      if (error instanceof CommandRegistryError && error.code === "unknown_command")
        return reply.code(404).send({ ok: false, error: "not_found" });
      return commandError(error, reply);
    }
  });
  // The user's whole registry in order, for the notify service's chat autocomplete.
  app.get("/commands/definitions", async (req) => {
    const registry = await customCommands.registry(userOf(req.headers["x-user-id"]));
    return ListCommandDefinitionsResponseSchema.parse({
      ok: true,
      data: { commands: registry.list().map((e) => e.def) },
    });
  });
  // The shipped system commands with their group and whether the user's overrides keep them on.
  app.get("/commands/system", async (req) => {
    const registry = await customCommands.registry(userOf(req.headers["x-user-id"]));
    return ListSystemCommandsResponseSchema.parse({
      ok: true,
      data: {
        commands: registry
          .list()
          .filter((e) => e.def.builtin)
          .map((e) => ({
            id: e.def.id,
            name: e.def.name,
            aliases: e.def.aliases,
            descriptionKey: e.def.descriptionKey,
            enabled: e.def.enabled,
            group: BUILTIN_GROUPS.get(e.def.id),
          })),
      },
    });
  });
  app.delete<{ Params: { name: string } }>("/commands/custom/:name", async (req, reply) => {
    try {
      await customCommands.remove(userOf(req.headers["x-user-id"]), req.params.name);
      return { ok: true, data: {} };
    } catch (error) {
      if (error instanceof CommandRegistryError && error.code === "unknown_command")
        return reply.code(404).send({ ok: false, error: "not_found" });
      return commandError(error, reply);
    }
  });
  app.post("/chat/message", async (req, reply) => {
    const parsed = ChatMessageRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_request" });
    const { sticker } = parsed.data;
    // The gateway sets x-user-id; a missing header is the single local user.
    const header = req.headers["x-user-id"];
    const userId = typeof header === "string" && header !== "" ? header : "local";
    const locale = await localeOf(userId);
    // notify names the chat the message came from; anything else is the web app.
    const from = ChannelKindSchema.safeParse(req.headers["x-chat-channel"]);
    const channel = from.success ? from.data : "web";
    const userEntryId = randomUUID();
    // The thread is a record, not part of the answer: a notify failure never loses the reply.
    const record = async (entry: Record<string, unknown>) => {
      try {
        await recordThreadEntry(userId, entry);
      } catch (error) {
        app.log.warn(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "thread entry not recorded",
        );
      }
    };
    const recordTurn = async (replyId: string, replyText: string) => {
      await record({
        id: userEntryId,
        author: "user",
        origin: channel,
        text: sticker ?? parsed.data.text,
        ...(sticker ? { sticker } : {}),
        createdAt: new Date().toISOString(),
      });
      await record({
        id: replyId,
        author: "bot",
        text: replyText,
        createdAt: new Date().toISOString(),
      });
    };
    if (sticker) {
      // ADR 0121: decided by code from locale keys, no command parsing and no model call.
      const messageId = randomUUID();
      const text = renderMessage(
        { key: sticker === "sleepy" ? "chat.sticker_sleepy" : "chat.sticker_reply", params: {} },
        locale,
      );
      await recordTurn(messageId, text);
      return ChatMessageResponseSchema.parse({
        ok: true,
        data: { messageId, reply: { text }, pendingConfirmations: [], degraded: false },
      });
    }
    const text0 = parsed.data.text ?? "";
    // Forwarded content is data: no command, no tool (principle 6). The schema defaults the flag
    // to true, so only a sender that says so is meant.
    const untrusted = (req.body as { untrusted?: unknown }).untrusted === true;
    let commandResult: Awaited<ReturnType<typeof commands.handle>> = null;
    try {
      if (!untrusted)
        commandResult = await commands.handle({
          channel,
          userId,
          text: text0,
          locale: locale,
        });
    } catch (error) {
      app.log.warn(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "command failed",
      );
      commandResult = {
        status: "refused" as const,
        reply: { key: "commands.not_available", params: {} },
      };
    }
    if (commandResult) {
      const messageId = randomUUID();
      const text = renderMessage(commandResult.reply, locale);
      await recordTurn(messageId, text);
      return ChatMessageResponseSchema.parse({
        ok: true,
        data: {
          messageId,
          reply: { text },
          pendingConfirmations: [],
          degraded: false,
        },
      });
    }
    const result = untrusted
      ? await chat.handleUntrusted(text0, "chat_paste", locale, userId)
      : await chat.handleMessage(text0, locale, userId);
    const text = "key" in result.reply ? renderMessage(result.reply, locale) : result.reply.text;
    await recordTurn(result.messageId, text);
    return ChatMessageResponseSchema.parse({ ok: true, data: { ...result, reply: { text } } });
  });
  return app;
}
