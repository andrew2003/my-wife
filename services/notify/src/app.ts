import type { AppConfig } from "@my-wife/config";
import {
  InboxQuerySchema,
  LocaleSchema,
  PushSubscriptionRequestSchema,
  SyncActionItemsRequestSchema,
  type CommandDefinition,
  type EventEnvelope,
} from "@my-wife/contracts";
import type { ActionItemService } from "./action-items/action-item-service";
import { suggestCommands } from "./commands/menu";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import { inboxKey, InMemoryInbox, type Inbox, type InboxEntry } from "./dispatch/dispatcher";
import {
  closeResolvedQuestion,
  InMemoryQuestionStore,
  QuestionService,
  type QuestionStore,
} from "./questions/question-service";
import { InvalidBotCredentialError, type TelegramBotService } from "./channels/telegram-bots";
import { type DiscordBotService } from "./channels/discord-bots";
import { InvalidPushEndpointError, type PushService } from "./push/push-service";

export const SERVICE_NAME = "notify";

export type NotifyDeps = ServiceDeps & {
  /** Web push; routes are mounted only when given. */
  push?: PushService;
  /** Per-user Telegram bots (ADR 0022); routes are mounted only when given. */
  telegramBots?: TelegramBotService;
  /** Action items ("To do") and the digest rule; routes are mounted only when given. */
  actionItems?: ActionItemService;
  /** Per-user Discord bots behind signed interaction webhooks (ADR 0022); mounted only when given. */
  discordBots?: DiscordBotService;
  /** Message history behind `GET /inbox`; defaults to an in-memory inbox. */
  inbox?: Inbox;
  /** Joins the question of a question message; defaults to an in-memory store. */
  questionStore?: QuestionStore;
  /** The user's command definitions (built-ins with overrides plus custom); enables autocomplete. */
  commandSource?: (userId: string) => Promise<CommandDefinition[]>;
  /** Time is a parameter so it can be simulated; defaults to the system clock. */
  now?: () => Date;
};

const INBOX_MAX_PAGE = 100;
/** Question messages are stored as `question-<questionId>` by the question service. */
const QUESTION_MESSAGE_PREFIX = "question-";
const CURSOR_PATTERN = /^[0-9TZ:.+-]+\|.+$/;

const SUGGEST_QUERY_MAX = 64;

const BOT_FIELD_MAX = 256;

/** Reads the two credential fields; anything else in the body is ignored. */
function parseBotCredentials(body: unknown): { botToken: string; botUsername: string } | null {
  const { botToken, botUsername } = (body ?? {}) as Record<string, unknown>;
  if (typeof botToken !== "string" || typeof botUsername !== "string") return null;
  if (
    !botToken ||
    !botUsername ||
    botToken.length > BOT_FIELD_MAX ||
    botUsername.length > BOT_FIELD_MAX
  )
    return null;
  return { botToken, botUsername };
}

/** Reads the three Discord credential fields; anything else in the body is ignored. */
function parseDiscordCredentials(
  body: unknown,
): { botToken: string; applicationId: string; publicKey: string } | null {
  const { botToken, applicationId, publicKey } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof botToken !== "string" ||
    typeof applicationId !== "string" ||
    typeof publicKey !== "string" ||
    !botToken ||
    botToken.length > BOT_FIELD_MAX ||
    applicationId.length > BOT_FIELD_MAX ||
    publicKey.length > BOT_FIELD_MAX
  )
    return null;
  return { botToken, applicationId, publicKey };
}

const UnsubscribeSchema = PushSubscriptionRequestSchema.pick({ endpoint: true });

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: NotifyDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });
  const inbox = deps.inbox ?? new InMemoryInbox();
  const questionStore = deps.questionStore ?? new InMemoryQuestionStore();
  const questions = new QuestionService({
    store: questionStore,
    clock: { now: deps.now ?? (() => new Date()) },
    defaultLocale: config.uiLanguage,
    // Only replies and expiry publish; neither runs through this instance yet.
    publish: async () => {},
    deliver: async (userId, message) => {
      await inbox.add(userId, { message, pendingDigest: false });
      // Thrown so the question is marked inbox only until a chat channel is wired.
      throw new Error("no chat channel is configured");
    },
  });
  app.decorate("onAsk", async (event: EventEnvelope) => questions.handleEvent(event));
  app.decorate("onAnomalyResolved", async (event: EventEnvelope) =>
    closeResolvedQuestion(questionStore, event),
  );
  {
    const questionOf = (userId: string, entry: InboxEntry) => {
      const { id, class: cls } = entry.message;
      if (cls !== "question" || !id.startsWith(QUESTION_MESSAGE_PREFIX)) return null;
      const record = questionStore.get(id.slice(QUESTION_MESSAGE_PREFIX.length));
      return record && record.userId === userId ? record.question : null;
    };

    // Newest first, keyset-paginated; `nextCursor` is opaque and null on the last page.
    app.get("/inbox", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const raw = req.query as Record<string, string | undefined>;
      if (raw.limit !== undefined && !/^\d+$/.test(raw.limit)) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_query" } });
      }
      // Larger limits are clamped to the cap rather than refused.
      const limit =
        raw.limit === undefined ? undefined : Math.min(Number(raw.limit), INBOX_MAX_PAGE);
      const parsed = InboxQuerySchema.safeParse({ ...raw, limit });
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_query" } });
      }
      const q = parsed.data;
      let after: string | null = null;
      if (q.cursor !== undefined && q.cursor !== "") {
        after = Buffer.from(q.cursor, "base64url").toString("utf8");
        if (!CURSOR_PATTERN.test(after)) {
          return reply.code(400).send({ ok: false, error: { code: "notify.invalid_cursor" } });
        }
      }
      const page = await inbox.page(userId, {
        limit: q.limit,
        after,
        accept: (entry) => {
          if (q.service !== undefined && entry.message.sourceService !== q.service) return false;
          if (q.class !== undefined && entry.message.class !== q.class) return false;
          if (q.state !== undefined && questionOf(userId, entry)?.state !== q.state) return false;
          return true;
        },
      });
      const items = page.items.map((entry) => ({
        id: entry.message.id,
        class: entry.message.class,
        messageKey: entry.message.message.key,
        params: entry.message.message.params,
        question: questionOf(userId, entry),
        createdAt: entry.message.createdAt,
      }));
      const last = page.items[page.items.length - 1];
      const nextCursor =
        page.next === null || !last
          ? null
          : Buffer.from(inboxKey(last.message)).toString("base64url");
      return { ok: true, data: { items, nextCursor } };
    });
  }

  const actionItems = deps.actionItems;
  if (actionItems) {
    const userOf = (h: unknown) => (typeof h === "string" && h !== "" ? h : null);
    app.get("/action-items", async (req, reply) => {
      const userId = userOf(req.headers["x-user-id"]);
      if (!userId)
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      return { ok: true, data: { items: await actionItems.list(userId) } };
    });
    app.put("/action-items", async (req, reply) => {
      const userId = userOf(req.headers["x-user-id"]);
      if (!userId)
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      const parsed = SyncActionItemsRequestSchema.safeParse(req.body);
      if (
        !parsed.success ||
        parsed.data.items.some((i) => i.ownerService !== parsed.data.ownerService)
      ) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_action_items" } });
      }
      await actionItems.sync(userId, parsed.data.ownerService, parsed.data.items);
      return { ok: true, data: { count: parsed.data.items.length } };
    });
  }

  const commandSource = deps.commandSource;
  if (commandSource) {
    // In-app chat autocomplete: suggestions for a bare `/prefix`.
    app.get("/commands/suggest", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const query = req.query as Record<string, unknown>;
      const locale = LocaleSchema.safeParse(query.locale ?? "vi");
      if (typeof query.q !== "string" || query.q.length > SUGGEST_QUERY_MAX || !locale.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_query" } });
      }
      const defs = await commandSource(userId);
      return { ok: true, data: { items: suggestCommands(query.q, defs, locale.data) } };
    });
  }

  const telegramBots = deps.telegramBots;
  if (telegramBots) {
    // The response never contains the bot token or the webhook secret.
    app.post("/channels/telegram", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const credentials = parseBotCredentials(req.body);
      if (!credentials) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
      }
      try {
        const data = await telegramBots.connect(userId, credentials);
        return reply.code(201).send({ ok: true, data });
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) {
          return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
        }
        throw err;
      }
    });

    app.get("/channels/telegram", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      return { ok: true, data: telegramBots.status(userId) };
    });

    // One route per user: the secret path segment identifies the user's bot.
    app.post("/webhooks/telegram/:secret", async (req, reply) => {
      const { secret } = req.params as { secret: string };
      const known = await telegramBots.handleWebhook(secret, req.body);
      if (!known) return reply.code(404).send({ ok: false, error: { code: "notify.not_found" } });
      return { ok: true };
    });
  }

  const discordBots = deps.discordBots;
  if (discordBots) {
    // The response never contains the bot token; the interactions URL is shown once at connect.
    app.post("/channels/discord", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      const credentials = parseDiscordCredentials(req.body);
      if (!credentials) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
      }
      try {
        const data = await discordBots.connect(userId, credentials);
        return reply.code(201).send({ ok: true, data });
      } catch (err) {
        if (err instanceof InvalidBotCredentialError) {
          return reply.code(400).send({ ok: false, error: { code: "notify.invalid_bot" } });
        }
        throw err;
      }
    });

    app.get("/channels/discord", async (req, reply) => {
      const userId = req.headers["x-user-id"];
      if (typeof userId !== "string" || userId === "") {
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      }
      return { ok: true, data: discordBots.status(userId) };
    });

    // Interactions are signed over the exact body, so this scope keeps the body as text.
    void app.register(async (scope) => {
      scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) =>
        done(null, body),
      );
      scope.post("/webhooks/discord/:secret", async (req, reply) => {
        const { secret } = req.params as { secret: string };
        const header = (name: string) => {
          const value = req.headers[name];
          return typeof value === "string" ? value : undefined;
        };
        const result = await discordBots.handleInteraction(secret, {
          signature: header("x-signature-ed25519"),
          timestamp: header("x-signature-timestamp"),
          rawBody: typeof req.body === "string" ? req.body : "",
        });
        if (result.status === 404) {
          return reply.code(404).send({ ok: false, error: { code: "notify.not_found" } });
        }
        if (result.status === 401) {
          return reply.code(401).send({ ok: false, error: { code: "notify.invalid_signature" } });
        }
        return result.body;
      });
    });
  }

  const push = deps.push;
  if (push) {
    const userOf = (header: unknown) => (typeof header === "string" && header ? header : null);

    app.post("/push/subscriptions", async (req, reply) => {
      const userId = userOf(req.headers["x-user-id"]);
      if (!userId)
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      const parsed = PushSubscriptionRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_subscription" } });
      }
      try {
        const { id } = await push.subscribe(userId, parsed.data);
        return reply.code(201).send({ ok: true, data: { id } });
      } catch (err) {
        if (err instanceof InvalidPushEndpointError) {
          return reply
            .code(400)
            .send({ ok: false, error: { code: "notify.invalid_subscription" } });
        }
        throw err;
      }
    });

    app.delete("/push/subscriptions", async (req, reply) => {
      const userId = userOf(req.headers["x-user-id"]);
      if (!userId)
        return reply.code(401).send({ ok: false, error: { code: "notify.unauthorized" } });
      const parsed = UnsubscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: { code: "notify.invalid_subscription" } });
      }
      await push.unsubscribe(userId, parsed.data.endpoint);
      return reply.code(204).send();
    });
  }
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Consumer of `ask.*`; creates the question once per question id. Wired by main.ts. */
    onAsk: (event: EventEnvelope) => Promise<void>;
    /** Consumer of `anomaly.resolved`; closes the pending chat question. Wired by main.ts. */
    onAnomalyResolved: (event: EventEnvelope) => Promise<void>;
  }
}
