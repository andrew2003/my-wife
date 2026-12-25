import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import type { FastifyReply } from "fastify";
import type { AppConfig } from "@my-wife/config";
import {
  AddAllowlistEntryRequestSchema,
  CompleteOnboardingStepRequestSchema,
  DeclareIncidentRequestSchema,
  SenderMapEntryRequestSchema,
  IsoDateTimeSchema,
  EVENT_SCHEMA_VERSION,
  ConsentKindSchema,
  ConsentRequestSchema,
  FeatureFlagSchema,
  SetFeatureFlagRequestSchema,
  OnboardingStepSchema,
  SupervisionLevelSchema,
  type ConsentKind,
  type RoutineLevel,
  GoogleCallbackQuerySchema,
  type SignInErrorCode,
  SETTINGS,
  type EventEnvelope,
  type EventPayload,
  type EventSubject,
  SETTING_KEYS,
  UpdateSettingRequestSchema,
  RuleTermsCycleSchema,
  UpdateRuleTermRequestSchema,
  type RuleTermsCycle,
  validateSettingValue,
  type SettingKey,
  type Weekday,
} from "@my-wife/contracts";
import { parseAuditQuery, queryAudit, redactAuditEntry } from "./audit-view";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import {
  PLATFORM_SETTINGS_ID,
  createMemoryStore,
  type IdentityStore,
  type AllowlistEntryRecord,
  type OnboardingStepRecord,
  type UserRecord,
} from "./store";
import {
  createConsentStore,
  effectiveSupervisionLevel,
  evaluateConsent,
  CONSENT_TRIGGERS,
  CONSENT_TEXT_VERSIONS,
  isRequiredConsent,
  type ConsentTrigger,
  type ConsentStore,
} from "./consents";
import { anonymisedEmail, type PenaltyPort } from "./deletion";
import { buildExportArchive, createExportStore, type ExportStore } from "./export";
import {
  type AuditWrite,
  createIncidentStore,
  incidentCoversUser,
  type Incident,
  type IncidentStore,
} from "./incidents";
import {
  createFeatureFlagStore,
  featureDisabledNoticeKey,
  type FeatureFlagStore,
} from "./feature-flags";
import {
  newOAuthBinding,
  OAUTH_COOKIE,
  OAUTH_TTL_SECONDS,
  openBinding,
  pkceChallenge,
  sealBinding,
  type GoogleSignIn,
} from "./google-sign-in";
import { STARTER_PACKS } from "./starter-packs";
import {
  CHECKLIST_STEPS,
  resolveItem,
  runCheck,
  type ChecklistChecks,
  type ChecklistStep,
} from "./checklist";
import { SKIP_FORBIDDEN_STEPS, buildSetupProgress, type SetupFacts } from "./setup-progress";
import { createSenderMapStore, type SenderMapEntry, type SenderMapStore } from "./sender-map";
import { encryptSecret, parseKeyring } from "./secrets-crypto";
import { isSignedSettingKey, type SignedCycleLock } from "./signed-cycle-lock";
import {
  NEXT_TERMS_KEY,
  TERM_KEYS,
  extendsOrder,
  pendingFor,
  pendingValue,
  pendingView,
  signedSettingValue,
  signedView,
  signingValues,
  type PendingTerms,
  type RuleContext,
  type SignedCycleTerms,
} from "./rule-terms";
import { createSigningLock } from "./signing-lock";
import { hashToken, newToken, signSession, verifySession } from "./tokens";
import type { WakeUpLevel } from "./wake-level";
import {
  TIME_ZONE_SWITCH_KEY,
  isValidTimeZone,
  planTimeZoneChange,
  type TimeZoneSwitch,
} from "./time-zone";

export const SERVICE_NAME = "identity";

export type IdentityDeps = ServiceDeps & {
  store?: IdentityStore;
  /** Consents and their audit trail; in memory unless a persistent store is passed. */
  consentStore?: ConsentStore;
  /** Open (suspended or due) penalties of a user, from `rules`. Without it none are assumed. */
  penalties?: PenaltyPort;
  /** Incidents and the admin audit log; in memory unless a persistent store is passed. */
  incidentStore?: IncidentStore;
  /** The global bank sender map; in memory unless a persistent store is passed. */
  senderMapStore?: SenderMapStore;
  /** Per-user feature flags; in memory unless a persistent store is passed. */
  featureFlagStore?: FeatureFlagStore;
  /** Built export archives; in memory until the Drizzle store lands. */
  exportStore?: ExportStore;
  /** Origin used to build download links (the gateway's public address). */
  exportBaseUrl?: string;
  /** Current consent text version per kind (default 1); raising it asks for consent again. */
  consentTextVersions?: Partial<Record<ConsentKind, number>>;
  /**
   * The level of the wake-up routine in force (`schedule`); `wake_photo` stays while it is
   * `commit`. Rejects when unknown. Without it no user is at `commit`.
   */
  wakeUpLevel?: WakeUpLevel;
  /** Real checks owned by other services (linked channel, verified forwarding). */
  checks?: ChecklistChecks;
  /** Whether a signed contract locks the user's signed settings (`rules`). Without it none is. */
  signedCycleLock?: SignedCycleLock;
  /** The current and drafted cycle (`budget`); rule terms per cycle need it and `signedTerms`. */
  ruleContext?: (userId: string) => Promise<RuleContext>;
  /** The values signed for a cycle (`rules`); null while it is unsigned. Rejects when unknown. */
  signedTerms?: (userId: string, cycleId: string) => Promise<SignedCycleTerms | null>;
  /** Time is a parameter so tests can simulate it. */
  now?: () => Date;
  /** Start-up values of identity's admin settings; a value the admin stored wins over them. */
  settings?: Partial<Record<SettingKey, number>>;
  /** Verifies a Google ID token and returns the verified email, or null. */
  googleVerifier?: (idToken: string) => Promise<{ email: string } | null>;
  /** Google sign-in provider for the redirect flow (ADR 0044); without one sign-in fails back to the login screen. */
  googleSignIn?: GoogleSignIn;
  /** Public address of the web app, used for redirects and the Google redirect URI (default: relative). */
  webUrl?: string;
  /** Announces events (NATS in production); a failure must not undo the sign-up. */
  publish?: (event: EventEnvelope) => void | Promise<void>;
  /** The first admin: added to the allowlist automatically and signs in as an admin. */
  bootstrapAdminEmail?: string;
  /** Log destination; tests capture it to prove secrets never reach logs. */
  logStream?: Writable;
};

/** Kinds of secret a user can store; values are write-only through the API. */
const SECRET_KINDS = ["llm_key", "google_token"] as const;

const DAY = 86_400_000;

/** No session expires later than this; a huge stored lifetime must not break sign-in. */
const LATEST_SESSION_EXPIRY = Date.parse("9999-12-31T00:00:00.000Z");

/** The admin settings identity enforces itself. */
type OwnSettingKey =
  "identity.max_users" | "identity.session_ttl_days" | "admin.fresh_session_minutes";

type TermSources = {
  context: RuleContext;
  signedOf: (cycleId: string | undefined) => Promise<SignedCycleTerms | null>;
};

const validSetting = (key: SettingKey, value: unknown) => validateSettingValue(key, value).success;

function fail(reply: FastifyReply, status: number, code: string, extra: object = {}) {
  return reply.code(status).send({ ok: false, error: { code, ...extra } });
}

/** The export is superseded and goes away with the identity rework; its setting is removed (ADR 0042). */
const EXPORT_LINK_TTL_HOURS = 24;

export function createApp(config: AppConfig, deps: IdentityDeps = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
    logStream: deps.logStream,
  });
  const store = deps.store ?? createMemoryStore();
  const senderMap = deps.senderMapStore ?? createSenderMapStore();
  const now = deps.now ?? (() => new Date());
  const fallbackSetting = (key: OwnSettingKey): number =>
    deps.settings?.[key] ?? (SETTINGS[key].default as number);
  /**
   * The value the admin stored for the platform, read on every use so a change applies at once.
   * A missing or invalid value gives the default; null means the store could not be read.
   */
  async function storedSetting(key: OwnSettingKey): Promise<number | null> {
    try {
      const stored = (await store.getSettingOverrides(PLATFORM_SETTINGS_ID))[key];
      const checked = validateSettingValue(key, stored);
      return checked.success ? (checked.data as number) : fallbackSetting(key);
    } catch (err) {
      app.log.error(
        { key, errorName: err instanceof Error ? err.name : "unknown" },
        "admin setting unavailable",
      );
      return null;
    }
  }
  const setting = async (key: OwnSettingKey): Promise<number> =>
    (await storedSetting(key)) ?? fallbackSetting(key);
  const bootstrap = deps.bootstrapAdminEmail?.toLowerCase();

  const publicUser = (u: UserRecord) => ({
    id: u.id,
    email: u.email,
    state: u.state,
    role: u.role,
    locale: u.locale,
    lastSeenAt: u.lastSeenAt,
  });

  /** Publishes an event. A failure is logged (type and message only) and reported, never thrown. */
  async function emit<S extends EventSubject>(
    type: S,
    userId: string,
    payload: EventPayload<S>,
  ): Promise<boolean> {
    try {
      await deps.publish?.({
        id: randomUUID(),
        type,
        userId,
        occurredAt: now().toISOString(),
        schemaVersion: EVENT_SCHEMA_VERSION,
        payload,
      } as EventEnvelope);
      return true;
    } catch (err) {
      app.log.error(
        { eventType: type, err: err instanceof Error ? err.message : "unknown" },
        "event publish failed; it will be retried",
      );
      return false;
    }
  }

  /** user.activated is owed until published; every later sign-in retries it. */
  async function ensureActivated(user: UserRecord): Promise<UserRecord> {
    if (user.activatedEventAt) return user;
    if (!(await emit("user.activated", user.id, {}))) return user;
    const marked = { ...user, activatedEventAt: now().toISOString() };
    await store.saveUser(marked);
    return marked;
  }

  /** user.allowed is owed until published; every later sign-in retries it. */
  async function ensureAllowedAnnounced(user: UserRecord): Promise<UserRecord> {
    if (user.allowedEventAt) return user;
    if (!(await emit("user.allowed", user.id, {}))) return user;
    const marked = { ...user, allowedEventAt: now().toISOString() };
    await store.saveUser(marked);
    return marked;
  }

  /** A signed-in account in use: an active one owes user.activated, an onboarding one user.allowed. */
  async function settle(user: UserRecord): Promise<UserRecord> {
    if (user.state === "active") return ensureActivated(user);
    if (user.state === "onboarding") return ensureAllowedAnnounced(user);
    return user;
  }

  /** First sign-in of a listed address: default settings are the registry defaults. */
  async function createUser(email: string, role: "user" | "admin") {
    const user: UserRecord = {
      id: randomUUID(),
      email,
      state: "onboarding",
      role,
      locale: config.uiLanguage,
      lastSeenAt: null,
      activatedEventAt: null,
      allowedEventAt: null,
    };
    if (await store.insertUser(user)) return ensureAllowedAnnounced(user);
    // A concurrent first sign-in won the unique email; use its row.
    const winner = await store.findUserByEmail(email);
    return winner && (winner.state === "active" || winner.state === "onboarding")
      ? settle(winner)
      : ("identity.account_unavailable" as const);
  }

  const addedEntry = (email: string): AllowlistEntryRecord => ({
    email,
    addedBy: "system",
    addedAt: now().toISOString(),
  });

  /** Whether the address may use the app: it is listed, or it is the first admin. */
  async function isAllowed(email: string): Promise<boolean> {
    const address = email.toLowerCase();
    return address === bootstrap || (await store.findAllowlistEntry(address)) !== undefined;
  }

  /** The verified address is compared with the allowlist whatever its domain. */
  async function resolveUser(email: string) {
    const existing = await store.findUserByEmail(email);
    if (existing) {
      if (!(await isAllowed(email))) return "identity.not_allowed" as const;
      return existing.state === "active" || existing.state === "onboarding"
        ? settle(existing)
        : ("identity.account_unavailable" as const);
    }
    if (bootstrap && email === bootstrap) {
      // The first admin is on the list automatically (it does not count against the cap check).
      await store.insertAllowlistEntry(addedEntry(email));
      return createUser(email, "admin");
    }
    if (!(await store.findAllowlistEntry(email))) return "identity.not_allowed" as const;
    return createUser(email, "user");
  }

  /** The facts behind the setup items: real checks where they exist, recorded steps otherwise. */
  async function setupFacts(userId: string): Promise<SetupFacts> {
    const recorded = new Map(
      (await store.listOnboardingSteps(userId)).filter((r) => r.eventAt).map((r) => [r.step, r]),
    );
    return { recorded, checks: await realChecks(userId) };
  }

  /** The items with a real fact behind them; undefined means it could not be read. */
  async function realChecks(userId: string) {
    const [channel, llmKey, accounts, forwarding, camera] = await Promise.all([
      runCheck(deps.checks?.channelLinked, userId),
      runCheck(deps.checks?.llmKeyValid, userId),
      runCheck(withMappedSenders(deps.checks?.bankAccountsComplete), userId),
      runCheck(withMappedSenders(deps.checks?.forwardingVerified), userId),
      consentStatus(userId, "camera"),
    ]);
    return {
      connect_channel: channel,
      llm_key: llmKey,
      bank_accounts: accounts,
      mail_forwarding: forwarding,
      notifications_camera_install: camera.granted,
    };
  }

  /** A check that also needs the admin sender map; an unreadable map leaves it unchecked. */
  function withMappedSenders(check: ChecklistChecks["bankAccountsComplete"]) {
    return (
      check &&
      (async (userId: string) =>
        check(
          userId,
          (await senderMap.list()).map((e) => e.senderAddress),
        ))
    );
  }

  async function setupView(userId: string) {
    return buildSetupProgress(await setupFacts(userId));
  }

  async function session(user: UserRecord) {
    const ttl = (await setting("identity.session_ttl_days")) * DAY;
    const exp = new Date(Math.min(now().getTime() + ttl, LATEST_SESSION_EXPIRY));
    const id = randomUUID();
    await store.saveSession({
      id,
      userId: user.id,
      createdAt: now().toISOString(),
      expiresAt: exp.toISOString(),
      revokedAt: null,
    });
    return {
      user: publicUser(user),
      // First-time setup is shown only while the account is onboarding (spec 40 section 7).
      setup: user.state === "onboarding" ? await setupView(user.id) : null,
      expiresAt: exp.toISOString(),
      sessionToken: signSession(
        { sub: user.id, sid: id, exp: Math.floor(exp.getTime() / 1000) },
        config.sessionSecret,
      ),
    };
  }

  app.post("/auth/google", async (req, reply) => {
    const idToken = String((req.body as { idToken?: string } | undefined)?.idToken ?? "");
    // The verifier returns only an address Google reports as verified.
    const verified = deps.googleVerifier ? await deps.googleVerifier(idToken) : null;
    if (!verified) return fail(reply, 401, "identity.invalid_credentials");
    const user = await resolveUser(verified.email.trim().toLowerCase());
    if (typeof user === "string") return fail(reply, 403, user);
    return { ok: true, data: await session(user) };
  });

  // ---- Google sign-in redirect flow (ADR 0044) ----
  const webBase = (deps.webUrl ?? "").replace(/\/$/, "");
  const redirectUri = `${webBase}/api/auth/google/callback`;
  const secure = config.nodeEnv === "production" ? "; Secure" : "";
  const oauthCookie = (value: string, maxAge: number) =>
    `${OAUTH_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
  const cookieOf = (header: string | undefined, name: string) =>
    (header ?? "")
      .split(";")
      .map((p) => p.trim())
      .find((p) => p.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const toLogin = (reply: FastifyReply, code: SignInErrorCode) =>
    reply.header("set-cookie", oauthCookie("", 0)).redirect(`${webBase}/login?error=${code}`, 302);

  // The query holds the one-time code, so these routes do not log requests.
  app.get("/auth/google", { logLevel: "silent" }, async (_req, reply) => {
    const provider = deps.googleSignIn;
    if (!provider) return toLogin(reply, "identity.sign_in_failed");
    const binding = newOAuthBinding(now());
    const url = provider.authorizationUrl({
      state: binding.state,
      nonce: binding.nonce,
      codeChallenge: pkceChallenge(binding.verifier),
      redirectUri,
    });
    return reply
      .header(
        "set-cookie",
        oauthCookie(sealBinding(binding, config.sessionSecret), OAUTH_TTL_SECONDS),
      )
      .header("cache-control", "no-store")
      .redirect(url, 302);
  });

  app.get("/auth/google/callback", { logLevel: "silent" }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const provider = deps.googleSignIn;
    const sealed = cookieOf(req.headers.cookie, OAUTH_COOKIE);
    const binding = sealed ? openBinding(sealed, config.sessionSecret, now()) : null;
    const query = GoogleCallbackQuerySchema.safeParse(req.query);
    if (!provider || !binding || !query.success || query.data.state !== binding.state) {
      return toLogin(reply, "identity.sign_in_failed");
    }
    if (query.data.error !== undefined) {
      return toLogin(
        reply,
        query.data.error === "access_denied"
          ? "identity.sign_in_cancelled"
          : "identity.sign_in_failed",
      );
    }
    let verified: { email: string } | null;
    try {
      verified = await provider.exchange({
        code: query.data.code ?? "",
        codeVerifier: binding.verifier,
        nonce: binding.nonce,
        redirectUri,
      });
    } catch {
      verified = null;
    }
    if (!verified) return toLogin(reply, "identity.sign_in_failed");
    const user = await resolveUser(verified.email.trim().toLowerCase());
    if (typeof user === "string") {
      return toLogin(
        reply,
        user === "identity.not_allowed" ? user : "identity.account_unavailable",
      );
    }
    const made = await session(user);
    const maxAge = Math.max(
      0,
      Math.floor((new Date(made.expiresAt).getTime() - now().getTime()) / 1000),
    );
    return reply
      .header("set-cookie", [
        `mw_session=${made.sessionToken}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`,
        oauthCookie("", 0),
      ])
      .redirect(`${webBase}${user.state === "onboarding" ? "/onboarding" : "/"}`, 302);
  });

  /** Ends the session named by the token; idempotent, so a missing or stale token is a no-op. */
  app.post("/auth/sign-out", async (req, reply) => {
    const token = String((req.body as { token?: string } | undefined)?.token ?? "");
    const payload = verifySession(token, config.sessionSecret, now());
    const stored = payload ? await store.findSession(payload.sid) : undefined;
    if (stored && !stored.revokedAt) await store.revokeSession(stored.id, now().toISOString());
    return reply.code(204).send();
  });

  /** The gateway sets the verified user id; services never read the session cookie. */
  const callerId = (headers: Record<string, unknown>) => {
    const id = headers["x-user-id"];
    return typeof id === "string" && id ? id : null;
  };

  /** Internal read of the profile language; ai uses it to reply in the user's language. */
  app.get("/profile/locale", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const user = await store.findUserById(userId);
    if (!user) return fail(reply, 404, "identity.user_not_found");
    return { ok: true, data: { locale: user.locale } };
  });

  /** The profile language (vi or en); the web switch and chat commands write it here. */
  app.put("/profile/locale", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const locale = (req.body as { locale?: unknown } | undefined)?.locale;
    if (locale !== "vi" && locale !== "en") return fail(reply, 400, "identity.invalid_locale");
    const user = await store.findUserById(userId);
    if (!user) return fail(reply, 404, "identity.user_not_found");
    if (user.locale !== locale) await store.saveUser({ ...user, locale });
    return { ok: true, data: { locale } };
  });

  /**
   * Registry default merged with the overrides: the user's own for user settings, the
   * platform's for admin settings, which apply to everyone (spec 02).
   */
  async function readSettings(userId: string) {
    const own = await store.getSettingOverrides(userId);
    const platform = await store.getSettingOverrides(PLATFORM_SETTINGS_ID);
    const values: Record<string, unknown> = {};
    for (const key of SETTING_KEYS) {
      const overrides = SETTINGS[key].scope === "admin" ? platform : own;
      // A file limit stored before its upper bound existed is not in force, so it is not served
      // either: what is shown is what `rules` enforces (ADR 0163).
      const stored =
        Object.prototype.hasOwnProperty.call(overrides, key) &&
        (key !== "evidence.max_file_mb" || SETTINGS[key].schema.safeParse(overrides[key]).success);
      values[key] = stored ? overrides[key] : SETTINGS[key].default;
    }
    return values;
  }

  app.get("/settings", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    return { ok: true, data: { values: await readSettings(userId) } };
  });

  // One change of a user's pending terms at a time: each is a read, then a write.
  const termsQueues = new Map<string, Promise<unknown>>();
  const signingLock = createSigningLock(now);

  function inTermsQueue<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const run = (termsQueues.get(userId) ?? Promise.resolve()).then(task);
    const settled = run.catch(() => undefined);
    termsQueues.set(userId, settled);
    void settled.then(() => {
      if (termsQueues.get(userId) === settled) termsQueues.delete(userId);
    });
    return run;
  }

  async function readPending(userId: string): Promise<PendingTerms> {
    return ((await store.getSettingOverrides(userId))[NEXT_TERMS_KEY] ?? {}) as PendingTerms;
  }

  const auditOf = (userId: string, key: string, before: unknown, after: unknown) => ({
    id: randomUUID(),
    userId,
    actorId: userId,
    key,
    before,
    after,
    at: now().toISOString(),
  });

  const savePending = (userId: string, before: PendingTerms, after: PendingTerms) =>
    store.saveSetting(
      userId,
      NEXT_TERMS_KEY,
      after,
      auditOf(userId, NEXT_TERMS_KEY, before, after),
    );

  /** Null when `budget` or `rules` cannot be read: nothing is answered on a guess. */
  async function readTermSources(userId: string) {
    const { ruleContext, signedTerms } = deps;
    if (!ruleContext || !signedTerms) return null;
    try {
      const context = await ruleContext(userId);
      const signedOf = (cycleId: string | undefined) =>
        cycleId ? signedTerms(userId, cycleId) : Promise.resolve(null);
      return { context, signedOf };
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, "rule terms unavailable");
      return null;
    }
  }

  async function termsView(userId: string, which: RuleTermsCycle, sources: TermSources) {
    const { context, signedOf } = sources;
    const cycle = which === "next" ? context.next : context.current;
    const signed = await signedOf(cycle?.cycleId);
    const live = await readSettings(userId);
    const terms =
      signed && cycle
        ? signedView(signed, live, cycle)
        : pendingView(
            cycle ? signingValues(live, await readPending(userId), cycle, context) : live,
            cycle,
            context.penaltySavingsUnlock,
          );
    return { cycle: which, cycleId: cycle?.cycleId ?? null, signed: signed !== null, terms };
  }

  app.get("/settings/rule-terms", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const which = RuleTermsCycleSchema.safeParse(
      (req.query as { cycle?: unknown }).cycle ?? "current",
    );
    if (!which.success) return fail(reply, 400, "identity.invalid_setting");
    const sources = await readTermSources(userId);
    if (!sources) return fail(reply, 503, "identity.terms_unavailable");
    if (which.data === "next" && !sources.context.next)
      return fail(reply, 404, "identity.no_next_draft");
    try {
      return { ok: true, data: await termsView(userId, which.data, sources) };
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "rule terms unavailable");
      return fail(reply, 503, "identity.terms_unavailable");
    }
  });

  /** Writes one term of the drafted next cycle; the running cycle and settings do not change. */
  app.put("/settings/rule-terms", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const body = UpdateRuleTermRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, "identity.invalid_setting");
    const key = TERM_KEYS[body.data.term];
    const sources = await readTermSources(userId);
    if (!sources) return fail(reply, 503, "identity.terms_unavailable");
    const { next } = sources.context;
    if (!next) return fail(reply, 404, "identity.no_next_draft");
    const value = pendingValue(body.data, next);
    // The order is kept as category origins, so only the other values have the shape of the setting.
    if (value === undefined || (body.data.term !== "deductionOrder" && !validSetting(key, value)))
      return fail(reply, 400, "identity.invalid_setting");
    try {
      // Checked in the queue: a write that waited must see a signature made meanwhile.
      const stored = await inTermsQueue(userId, async () => {
        // A signature being stored right now counts as one already made.
        if (signingLock.holds(userId, next.cycleId)) return false;
        if (await sources.signedOf(next.cycleId)) return false;
        const pending = await readPending(userId);
        await savePending(userId, pending, {
          ...pending,
          [key]: { value, sequence: next.sequence },
        });
        return true;
      });
      if (!stored)
        return fail(reply, 409, "identity.signed_cycle_locked", {
          details: { reason: "signed_cycle_locked" },
        });
      return { ok: true, data: await termsView(userId, "next", sources) };
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "rule terms unavailable");
      return fail(reply, 503, "identity.terms_unavailable");
    }
  });

  /** Internal (not behind the gateway): the settings `rules` signs the named cycle with. */
  app.get("/internal/rule-terms/settings", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const { cycleId } = req.query as { cycleId?: string };
    const live = await readSettings(userId);
    if (!deps.ruleContext) return { ok: true, data: { values: live } };
    let context: RuleContext;
    try {
      context = await deps.ruleContext(userId);
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "rule terms unavailable");
      return fail(reply, 503, "identity.terms_unavailable");
    }
    const cycle = [context.current, context.next].find((c) => c?.cycleId === cycleId);
    const values = cycle
      ? signingValues(
          live,
          // After the writes already accepted, so a signature never misses one.
          await inTermsQueue(userId, async () => {
            if (cycle.cycleId === context.next?.cycleId) signingLock.hold(userId, cycle.cycleId);
            return readPending(userId);
          }),
          cycle,
          context,
        )
      : live;
    return { ok: true, data: { values } };
  });

  /**
   * Internal: once the signed cycle is the current one, the values written for it become the
   * settings in force, as signed. So does a deduction order the signature only added to. Safe to repeat; anything else changes nothing.
   */
  app.post("/internal/rule-terms/apply", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const cycleId = (req.body as { cycleId?: unknown } | undefined)?.cycleId;
    const sources = await readTermSources(userId);
    if (!sources) return fail(reply, 503, "identity.terms_unavailable");
    const { current } = sources.context;
    if (!current || current.cycleId !== cycleId) return { ok: true, data: { changedKeys: [] } };
    const signed = await sources.signedOf(current.cycleId);
    if (!signed) return { ok: true, data: { changedKeys: [] } };
    const changedKeys = await inTermsQueue(userId, async () => {
      const pending = await readPending(userId);
      const due = pendingFor(pending, current.sequence);
      const live = await readSettings(userId);
      const orderKey = TERM_KEYS.deductionOrder;
      const keys = due.map(([key]) => key);
      // Without this the next draft would read an added category as left out on purpose.
      const grown =
        !keys.includes(orderKey) &&
        extendsOrder(
          live[orderKey] as string[],
          signed.terms?.wantDeductionOrder ?? [],
          sources.context.categoryOrigins,
        );
      if (grown) keys.push(orderKey);
      if (keys.length === 0) return [];
      const signedWith = signingValues(live, pending, current, sources.context);
      const rest = { ...pending };
      // Only what was due is taken: a grown order may sit next to one written for a later draft.
      for (const [key] of due) delete rest[key];
      const changes = keys.flatMap((key) => {
        const value = signedSettingValue(signed, key) ?? signedWith[key];
        if (JSON.stringify(live[key]) === JSON.stringify(value)) return [];
        return [{ key, value, audit: auditOf(userId, key, live[key], value) }];
      });
      // One transaction: the settings and the emptied pending values change together.
      const emptied = {
        key: NEXT_TERMS_KEY,
        value: rest,
        audit: auditOf(userId, NEXT_TERMS_KEY, pending, rest),
      };
      await store.saveSettings(userId, due.length > 0 ? [...changes, emptied] : changes);
      return changes.map((c) => c.key);
    });
    if (changedKeys.length > 0) await emit("user.updated", userId, { changedKeys });
    return { ok: true, data: { changedKeys } };
  });

  /**
   * The latest time zone switch-over (old zone, new zone, instants, earlier switch-overs), or
   * null when none.
   */
  app.get("/settings/time-zone-switch", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const overrides = await store.getSettingOverrides(userId);
    return { ok: true, data: { switch: overrides[TIME_ZONE_SWITCH_KEY] ?? null } };
  });

  app.put("/settings", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const body = UpdateSettingRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, "identity.invalid_setting");
    const { key, value: raw } = body.data;
    const checked = validateSettingValue(key, raw);
    if (!checked.success) return fail(reply, 400, "identity.invalid_setting");
    // Admin-scope keys need the admin role set by the gateway; same convention as /invitations.
    if (SETTINGS[key].scope === "admin" && req.headers["x-user-role"] !== "admin")
      return fail(reply, 403, "identity.forbidden");
    // Platform settings need a recent sign-in (spec 50 section 1); the gateway sets the flag
    // from the verified session, and a missing one counts as stale.
    if (SETTINGS[key].scope === "admin" && req.headers["x-session-fresh"] !== "true")
      return fail(reply, 401, "gateway.fresh_session_required");
    if (key === "calendar.time_zone" && !isValidTimeZone(String(checked.data)))
      return fail(reply, 400, "identity.invalid_setting");
    const current = await readSettings(userId);
    const before = current[key];
    if (
      deps.signedCycleLock &&
      isSignedSettingKey(key) &&
      JSON.stringify(before) !== JSON.stringify(checked.data)
    ) {
      let locked: boolean;
      try {
        locked = await deps.signedCycleLock(userId);
      } catch (err) {
        // Not saving is the safe side: a signed value must not change on a guess.
        req.log.warn({ err }, "signed cycle lock unavailable");
        return fail(reply, 503, "identity.lock_unavailable");
      }
      if (locked)
        return fail(reply, 409, "identity.signed_cycle_locked", {
          details: { reason: "signed_cycle_locked", offer: "next_cycle" },
        });
    }
    const at = now().toISOString();
    // An admin setting is stored once for the platform, so it survives the admin's account.
    const owner = SETTINGS[key].scope === "admin" ? PLATFORM_SETTINGS_ID : userId;
    // A zone change keeps every clock time. The running week closes at the instant it already
    // had, also after earlier changes; the new zone applies from the next week (spec 40 section 2).
    const zoneChanged =
      key === "calendar.time_zone" && JSON.stringify(before) !== JSON.stringify(checked.data);
    // Internal records are not in the settings values.
    const previous = zoneChanged
      ? ((await store.getSettingOverrides(userId))[TIME_ZONE_SWITCH_KEY] as
          TimeZoneSwitch | undefined)
      : undefined;
    const plan = zoneChanged
      ? planTimeZoneChange({
          previous,
          now: now(),
          fromZone: String(before),
          toZone: String(checked.data),
          weekStartDay: current["calendar.week_start_day"] as Weekday,
        })
      : undefined;
    const effectiveFrom = plan?.runningWeekClosesAt ?? at;
    if (JSON.stringify(before) !== JSON.stringify(checked.data)) {
      const audit = (k: string, b: unknown, a: unknown) => ({
        id: randomUUID(),
        userId: owner,
        actorId: userId,
        key: k,
        before: b,
        after: a,
        at,
      });
      if (plan) {
        // One transaction: the new zone and the switch-over record, so the old-zone close of
        // the running week is never lost.
        await store.saveSettings(userId, [
          { key, value: checked.data, audit: audit(key, before, checked.data) },
          {
            key: TIME_ZONE_SWITCH_KEY,
            value: {
              fromZone: plan.fromZone,
              toZone: String(checked.data),
              changedAt: at,
              switchesAt: plan.runningWeekClosesAt,
              nextWeekClosesAt: plan.nextWeekClosesAt,
              ...(plan.earlier ? { earlier: plan.earlier } : {}),
            },
            audit: audit(TIME_ZONE_SWITCH_KEY, previous, plan),
          },
        ]);
      } else {
        await store.saveSetting(owner, key, checked.data, audit(key, before, checked.data));
      }
      await emit("user.updated", userId, { changedKeys: [key] });
    }
    // The newer value wins over one written for the next cycle.
    await inTermsQueue(userId, async () => {
      const pending = await readPending(userId);
      if (!pending[key]) return;
      const rest = { ...pending };
      delete rest[key];
      await savePending(userId, pending, rest);
    });
    // Saving the zone during first-time setup is the user's confirmation of it, also when the
    // value is the one already in force (ADR 0070).
    if (
      key === "calendar.time_zone" &&
      (await store.findUserById(userId))?.state === "onboarding" &&
      !(await recordStep(userId, "time_zone", false))
    )
      return fail(reply, 503, "identity.event_unavailable");
    // Tightening or loosening is classified by `rules`; until it is wired every change is
    // effective now (see docs/decisions.md).
    return { ok: true, data: { key, direction: "tightening" as const, effectiveFrom } };
  });

  /** Setup questions that map to a user setting; the answers are stored as those settings. */
  const SETUP_ANSWER_KEYS: readonly SettingKey[] = [
    "routine.wake.time",
    "routine.sleep.start",
    "schedule.work_start",
    "schedule.work_end",
    "schedule.best_focus_start",
    "schedule.best_focus_end",
    "budget.cycle_total_vnd",
    "budget.cycle_weeks",
    "budget.fixed_costs_note",
    "budget.first_account_bank",
  ];

  /** Stores validated values in one transaction and emits one `user.updated`; returns changed keys. */
  async function applySettings(
    userId: string,
    checked: [SettingKey, unknown][],
  ): Promise<SettingKey[]> {
    // Callers validate everything first: a bad value stores nothing.
    const current = await readSettings(userId);
    const at = now().toISOString();
    const changes = checked
      .filter(([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value))
      .map(([key, value]) => ({
        key,
        value,
        audit: {
          id: randomUUID(),
          userId,
          actorId: userId,
          key,
          before: current[key],
          after: value,
          at,
        },
      }));
    // One transaction: either every changed answer is saved or none, so the event never
    // misses a stored change.
    if (changes.length > 0) await store.saveSettings(userId, changes);
    const changedKeys = changes.map((c) => c.key);
    if (changedKeys.length > 0) await emit("user.updated", userId, { changedKeys });
    return changedKeys;
  }

  app.post("/onboarding/setup-answers", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const raw = (req.body as { answers?: unknown } | undefined)?.answers;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      return fail(reply, 400, "identity.invalid_setting");
    const entries = Object.entries(raw);
    if (entries.length === 0) return fail(reply, 400, "identity.invalid_setting");
    const checked: [SettingKey, unknown][] = [];
    for (const [key, value] of entries) {
      if (!(SETUP_ANSWER_KEYS as readonly string[]).includes(key))
        return fail(reply, 400, "identity.invalid_setting");
      const result = validateSettingValue(key as SettingKey, value);
      if (!result.success) return fail(reply, 400, "identity.invalid_setting");
      checked.push([key as SettingKey, result.data]);
    }
    const changedKeys = await applySettings(userId, checked);
    return { ok: true, data: { changedKeys } };
  });

  app.get("/onboarding/packs", async (req, reply) => {
    if (!callerId(req.headers)) return fail(reply, 401, "identity.unauthenticated");
    const packs = STARTER_PACKS.map((p) => ({
      id: p.id,
      nameKey: p.nameKey,
      descriptionKey: p.descriptionKey,
      settings: p.settings,
    }));
    return { ok: true, data: { packs } };
  });

  app.post("/onboarding/packs/:id/apply", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const { id } = req.params as { id: string };
    const pack = STARTER_PACKS.find((p) => p.id === id);
    if (!pack) return fail(reply, 404, "identity.pack_not_found");
    const checked: [SettingKey, unknown][] = [];
    for (const [key, value] of Object.entries(pack.settings)) {
      const result = validateSettingValue(key as SettingKey, value);
      if (!result.success) return fail(reply, 500, "identity.pack_invalid");
      checked.push([key as SettingKey, result.data]);
    }
    const changedKeys = await applySettings(userId, checked);
    return { ok: true, data: { packId: pack.id, changedKeys } };
  });

  /**
   * Records a finished step and announces it. The first submission wins; later ones only retry an
   * event that is still owed. Returns null when the event could not be sent.
   */
  async function recordStep(
    userId: string,
    step: EventPayload<"onboarding.step_completed">["step"],
    skipped: boolean,
  ): Promise<OnboardingStepRecord | null> {
    const record: OnboardingStepRecord = (await store.findOnboardingStep(userId, step)) ?? {
      userId,
      step,
      skipped,
      completedAt: now().toISOString(),
      eventAt: null,
    };
    if (record.eventAt) return record;
    await store.saveOnboardingStep(record);
    const sent = await emit("onboarding.step_completed", userId, {
      step,
      skipped: record.skipped,
    });
    if (!sent) return null;
    await store.saveOnboardingStep({ ...record, eventAt: now().toISOString() });
    return record;
  }

  app.post("/onboarding/steps", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const body = CompleteOnboardingStepRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, "identity.invalid_step");
    const { step } = body.data;
    // A required item decided only by its recorded step cannot be skipped: the first submission
    // wins, so a skip would lock the account out of activation. Checked items need no guard.
    if (body.data.skipped && SKIP_FORBIDDEN_STEPS.has(step))
      return fail(reply, 400, "identity.step_required");
    const record = await recordStep(userId, step, body.data.skipped);
    if (!record) return fail(reply, 503, "identity.event_unavailable");
    return { ok: true, data: { step, skipped: record.skipped } };
  });

  /** Setup progress: every item marked required or optional, and where to resume. */
  app.get("/onboarding/progress", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const user = await store.findUserById(userId);
    const progress = await setupView(userId);
    return {
      ok: true,
      data: {
        state: user?.state ?? "onboarding",
        items: progress.items,
        // An active account never sees setup again.
        resumeStep: user?.state === "active" ? null : progress.resumeStep,
        missing: user?.state === "active" ? [] : progress.missing,
      },
    };
  });

  /** Finishes setup: only when every required item is complete and the commitment is signed. */
  app.post("/onboarding/finish", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const user = await store.findUserById(userId);
    if (!user) return fail(reply, 404, "identity.not_found");
    if (user.state === "active") return { ok: true, data: { state: "active" as const } };
    if (user.state !== "onboarding") return fail(reply, 409, "identity.account_unavailable");
    const { missing } = await setupView(userId);
    if (missing.length > 0) return fail(reply, 409, "identity.setup_incomplete", { missing });
    // The event goes first: when it cannot be sent the account stays onboarding and a retry works.
    if (!(await emit("onboarding.completed", userId, {})))
      return fail(reply, 503, "identity.event_unavailable");
    const active = { ...user, state: "active" as const };
    await store.saveUser(active);
    await ensureActivated(active);
    return { ok: true, data: { state: "active" as const } };
  });

  /**
   * The setup checklist: every item reflects a real check (spec 40 section 7). Items with no
   * server-side fact (do_not_disturb) fall back to the recorded step.
   */
  app.get("/onboarding/checklist", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const recorded = new Map(
      (await store.listOnboardingSteps(userId)).filter((r) => r.eventAt).map((r) => [r.step, r]),
    );
    const results: Record<ChecklistStep, boolean | undefined> = {
      ...(await realChecks(userId)),
      do_not_disturb: undefined,
    };
    // Bank mail passes on facts only (ADR 0082): a recorded "done" never stands in for them.
    if (recorded.get("mail_forwarding")?.skipped === false) recorded.delete("mail_forwarding");
    return {
      ok: true,
      data: {
        items: CHECKLIST_STEPS.map((step) => resolveItem(step, results[step], recorded.get(step))),
      },
    };
  });

  /** Whether a step is finished (event delivered) and whether it was skipped. */
  app.get("/onboarding/steps/:step", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const step = OnboardingStepSchema.safeParse((req.params as { step: string }).step);
    if (!step.success) return fail(reply, 400, "identity.invalid_step");
    const record = await store.findOnboardingStep(userId, step.data);
    return {
      ok: true,
      data: {
        step: step.data,
        completed: Boolean(record?.eventAt),
        skipped: record?.skipped ?? false,
      },
    };
  });

  const keyring = config.secretsMasterKey
    ? parseKeyring({
        currentKeyId: config.secretsKeyId,
        masterKey: config.secretsMasterKey,
        previousKeys: config.secretsPreviousKeys,
      })
    : undefined;
  const secretKind = (req: { params: unknown }) => {
    const kind = (req.params as { kind: string }).kind;
    return (SECRET_KINDS as readonly string[]).includes(kind) ? kind : null;
  };

  /** Write-only: the value is encrypted at rest and no endpoint ever returns it (principle 7). */
  app.put("/secrets/:kind", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const kind = secretKind(req);
    if (!kind) return fail(reply, 400, "identity.invalid_secret_kind");
    if (!keyring) return fail(reply, 503, "identity.secrets_unavailable");
    const value = (req.body as { value?: unknown } | undefined)?.value;
    if (typeof value !== "string" || value.length === 0)
      return fail(reply, 400, "identity.invalid_secret");
    const sealed = encryptSecret(value, keyring, `${userId}:${kind}`);
    await store.saveSecret({ userId, kind, ...sealed, updatedAt: now().toISOString() });
    return { ok: true, data: { kind, keyId: sealed.keyId } };
  });

  /** Metadata only: which secrets exist, never their values. */
  app.get("/secrets", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const rows = await store.listSecrets(userId);
    return {
      ok: true,
      data: rows.map((r) => ({ kind: r.kind, keyId: r.keyId, updatedAt: r.updatedAt })),
    };
  });

  app.delete("/secrets/:kind", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const kind = secretKind(req);
    if (!kind) return fail(reply, 400, "identity.invalid_secret_kind");
    await store.deleteSecret(userId, kind);
    return { ok: true, data: { kind } };
  });

  const consents = deps.consentStore ?? createConsentStore();
  const requiredVersion = (kind: ConsentKind) =>
    deps.consentTextVersions?.[kind] ?? CONSENT_TEXT_VERSIONS[kind] ?? 1;
  const consentStatus = async (userId: string, kind: ConsentKind) =>
    evaluateConsent(await consents.find(userId, kind), requiredVersion(kind));
  const consentView = (r: {
    kind: ConsentKind;
    textVersion: number;
    grantedAt: string;
    revokedAt: string | null;
  }) => ({
    kind: r.kind,
    textVersion: r.textVersion,
    grantedAt: r.grantedAt,
    revokedAt: r.revokedAt,
  });

  app.get("/consents", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    return { ok: true, data: { consents: (await consents.list(userId)).map(consentView) } };
  });

  app.get("/consents/audit", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    return { ok: true, data: { audit: await consents.listAudit(userId) } };
  });

  app.post("/consents", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const body = ConsentRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, "identity.invalid_consent");
    const { kind, textVersion } = body.data;
    if (textVersion < requiredVersion(kind))
      return fail(reply, 409, "identity.consent_text_outdated");
    const at = now().toISOString();
    const record = { userId, kind, textVersion, grantedAt: at, revokedAt: null };
    await consents.save(record, {
      id: randomUUID(),
      userId,
      kind,
      action: "granted",
      textVersion,
      at,
    });
    await emit("consent.granted", userId, { kind, textVersion });
    return { ok: true, data: { consent: consentView(record) } };
  });

  app.delete("/consents/:kind", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const kind = ConsentKindSchema.safeParse((req.params as { kind?: string }).kind);
    if (!kind.success) return fail(reply, 400, "identity.invalid_consent");
    const existing = await consents.find(userId, kind.data);
    // Required consents stay while the account is active (spec 40 section 3).
    if (isRequiredConsent(kind.data) && (await store.findUserById(userId))?.state === "active")
      return fail(reply, 409, "identity.consent_required");
    if (!existing || existing.revokedAt)
      return { ok: true, data: { kind: kind.data, revoked: false } };
    if (kind.data === "wake_photo" && deps.wakeUpLevel) {
      let level: RoutineLevel | undefined;
      try {
        level = await deps.wakeUpLevel(userId);
      } catch (err) {
        // Keeping the consent is the safe side: a committed wake-up needs its photo.
        req.log.warn({ err }, "wake-up level unavailable");
        return fail(reply, 503, "identity.wake_level_unavailable");
      }
      if (level === "commit") return fail(reply, 409, "identity.consent_required");
    }
    const at = now().toISOString();
    await consents.save(
      { ...existing, revokedAt: at },
      {
        id: randomUUID(),
        userId,
        kind: kind.data,
        action: "revoked",
        textVersion: existing.textVersion,
        at,
      },
    );
    await emit("consent.revoked", userId, { kind: kind.data });
    return { ok: true, data: { kind: kind.data, revoked: true } };
  });

  /** Which consent to ask for at a moment (first evidence upload, wake-up raised to commit). */
  app.post("/consents/ask", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const trigger = (req.body as { trigger?: unknown } | undefined)?.trigger;
    if (typeof trigger !== "string" || !Object.hasOwn(CONSENT_TRIGGERS, trigger))
      return fail(reply, 400, "identity.invalid_consent_trigger");
    const kind = CONSENT_TRIGGERS[trigger as ConsentTrigger];
    return { ok: true, data: { kind, needed: !(await consentStatus(userId, kind)).granted } };
  });

  /** Query for other services (ingest on mail arrival, sync, monitor): is this feature allowed now? */
  app.get("/consents/:kind/check", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const kind = ConsentKindSchema.safeParse((req.params as { kind?: string }).kind);
    if (!kind.success) return fail(reply, 400, "identity.invalid_consent");
    return { ok: true, data: { kind: kind.data, ...(await consentStatus(userId, kind.data)) } };
  });

  /** Query for monitor: the level it may run, given the camera consent. */
  app.post("/consents/supervision-level", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const body = SupervisionLevelSchema.safeParse(
      (req.body as { requested?: unknown } | undefined)?.requested,
    );
    if (!body.success) return fail(reply, 400, "identity.invalid_supervision_level");
    const cameraAvailable = (await consentStatus(userId, "camera")).granted;
    return {
      ok: true,
      data: {
        requested: body.data,
        level: effectiveSupervisionLevel(body.data, cameraAvailable),
        cameraAvailable,
      },
    };
  });

  const exportStore = deps.exportStore ?? createExportStore();
  const exportBase = (deps.exportBaseUrl ?? "http://localhost").replace(/\/+$/, "");

  /** Builds the archive now, keeps it for a fixed lifetime (ADR 0042), then announces it. */
  app.post("/export", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const user = await store.findUserById(userId);
    if (!user) return fail(reply, 404, "identity.user_not_found");
    const at = now();
    const archive = buildExportArchive({
      user,
      settings: await readSettings(userId),
      settingAudit: await store.listSettingAudit(userId),
      consents: await consents.list(userId),
      consentAudit: await consents.listAudit(userId),
      onboarding: await store.listOnboardingSteps(userId),
      now: at,
    });
    const ttlMs = EXPORT_LINK_TTL_HOURS * 3_600_000;
    const expiresAt = new Date(at.getTime() + ttlMs).toISOString();
    const token = newToken();
    await exportStore.save(hashToken(token), { userId, expiresAt, archive });
    // The link is returned only to the caller; the event carries just the expiry.
    await emit("export.ready", userId, { expiresAt });
    return { ok: true, data: { downloadUrl: `${exportBase}/exports/${token}`, expiresAt } };
  });

  app.get("/exports/:token", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const token = String((req.params as { token?: string }).token ?? "");
    const record = await exportStore.find(hashToken(token));
    if (!record || record.userId !== userId) return fail(reply, 404, "identity.export_not_found");
    if (new Date(record.expiresAt).getTime() <= now().getTime())
      return fail(reply, 410, "identity.export_expired");
    return reply
      .header("content-disposition", 'attachment; filename="my-wife-export.json"')
      .send(record.archive);
  });

  /** Penalty state comes through a port (rules owns it); a failure means "unknown", never "none". */
  async function openPenalties(userId: string) {
    // Fail closed: without a port the ledger is unknown, so nothing may be erased or closed.
    if (!deps.penalties) throw new Error("penalty port is not configured");
    return deps.penalties.listOpen(userId);
  }

  /** Marks an already anonymised account closed and announces it. */
  async function closeAccount(user: UserRecord) {
    await store.saveUser({ ...user, state: "closed" });
    await emit("user.closed", user.id, {});
  }

  /**
   * Deletion (spec 40 section 1 and 6). Personal data is anonymised at once; the account stays
   * `closing` while penalties are suspended or due, and only then is it `closed`.
   */
  app.post("/account/deletion", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const user = await store.findUserById(userId);
    if (!user) return fail(reply, 404, "identity.user_not_found");
    // A request that failed half-way leaves the account `closing`; the repeat finishes the work
    // (already confirmed, and the email may be anonymised by now). Erasing is idempotent.
    const resume = user.state === "closing";
    if (user.state !== "active" && !resume)
      return fail(reply, 409, "identity.deletion_not_allowed");
    const typed = (req.body as { confirmation?: unknown } | undefined)?.confirmation;
    if (
      !resume &&
      (typeof typed !== "string" || typed.trim().toLowerCase() !== user.email.toLowerCase())
    )
      return fail(reply, 400, "identity.deletion_not_confirmed");
    let open;
    try {
      open = await openPenalties(userId);
    } catch (err) {
      app.log.error(
        { err: err instanceof Error ? err.message : "unknown" },
        "penalty lookup failed; nothing was deleted",
      );
      return fail(reply, 503, "identity.penalties_unavailable");
    }
    const closing = { ...user, state: "closing" as const };
    if (!resume) await store.saveUser(closing);
    await store.eraseUserData(userId, anonymisedEmail(userId));
    await consents.deleteAll(userId);
    await exportStore.deleteByUser(userId);
    await emit("user.closing", userId, { reason: "deletion_requested" });
    if (open.length > 0) return { ok: true, data: { state: "closing", exportOffered: true } };
    await closeAccount({ ...closing, email: anonymisedEmail(userId) });
    return { ok: true, data: { state: "closed", exportOffered: true } };
  });

  /** Internal job: closes every closing account whose penalties are all settled. */
  app.post("/jobs/closing", async () => {
    let closed = 0;
    for (const user of await store.listUsersByState("closing")) {
      try {
        if ((await openPenalties(user.id)).length > 0) continue;
      } catch {
        continue;
      }
      await closeAccount(user);
      closed++;
    }
    return { ok: true, data: { closed } };
  });

  let finishing: Promise<void> | undefined;

  /**
   * A removal that failed part way leaves an unlisted account that is not suspended yet, or that
   * still has live sessions. The next job that lists users finishes it, so user.suspended goes out
   * without the admin repeating the request. Concurrent callers share one run.
   */
  function finishRemovals(): Promise<void> {
    finishing ??= (async () => {
      for (const state of ["active", "onboarding", "suspended"] as const) {
        for (const user of await store.listUsersByState(state)) {
          try {
            if (!(await isAllowed(user.email))) await suspendAccount(user.email);
          } catch (err) {
            app.log.error(
              { userId: user.id, err: err instanceof Error ? err.message : "unknown" },
              "suspension after a removal failed; it will be retried",
            );
          }
        }
      }
    })().finally(() => {
      finishing = undefined;
    });
    return finishing;
  }

  /**
   * Internal: the ids of active accounts, for jobs of other services (the monitor late-start
   * check). An account whose address is off the allowlist is never returned. The gateway never
   * forwards a client header, so a request that carries the marker came from a service, not from
   * a browser.
   */
  app.get("/internal/users", async (req, reply) => {
    if (!req.headers["x-internal-service"]) return fail(reply, 403, "identity.forbidden");
    await finishRemovals();
    const userIds: string[] = [];
    for (const user of await store.listUsersByState("active")) {
      if (await isAllowed(user.email)) userIds.push(user.id);
    }
    return { ok: true, data: { userIds } };
  });

  /** Internal: the gateway verifies every request's session through this. */
  app.post("/sessions/verify", async (req, reply) => {
    const token = String((req.body as { token?: string } | undefined)?.token ?? "");
    const payload = verifySession(token, config.sessionSecret, now());
    const user = payload ? await store.findUserById(payload.sub) : undefined;
    const stored = payload ? await store.findSession(payload.sid) : undefined;
    if (
      !payload ||
      !user ||
      (user.state !== "active" && user.state !== "onboarding") ||
      !stored ||
      stored.userId !== user.id ||
      stored.revokedAt ||
      // A removal that failed part way leaves the account and its sessions live.
      !(await isAllowed(user.email))
    )
      return fail(reply, 401, "identity.invalid_session");
    // Unreadable means stale: the default could be looser than the value the admin stored.
    const freshMinutes = await storedSetting("admin.fresh_session_minutes");
    return {
      ok: true,
      data: {
        user: publicUser(user),
        expiresAt: new Date(payload.exp * 1000).toISOString(),
        // Admin screens need a sign-in within admin.fresh_session_minutes (spec 50 section 1).
        fresh:
          freshMinutes !== null &&
          now().getTime() - new Date(stored.createdAt).getTime() <= freshMinutes * 60_000,
      },
    };
  });

  // ---- Admin incidents (spec 50 section 3) ----
  const incidents = deps.incidentStore ?? createIncidentStore();

  const adminId = (headers: Record<string, unknown>) =>
    headers["x-user-role"] === "admin" ? callerId(headers) : null;

  async function record(
    actor: string,
    action: string,
    before: Incident | null,
    after: Incident,
  ): Promise<void> {
    const snap = (i: Incident | null) =>
      i && {
        state: i.state,
        startsAt: i.startsAt,
        endsAt: i.endsAt,
        scope: i.scope,
        reason: i.reason,
      };
    await incidents.save(after, {
      id: randomUUID(),
      actorId: actor,
      action,
      targetId: after.id,
      before: snap(before),
      after: snap(after),
      at: now().toISOString(),
    });
  }

  app.post("/admin/incidents", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const parsed = DeclareIncidentRequestSchema.safeParse(req.body);
    const reason = parsed.success ? parsed.data.reason.trim() : "";
    if (!parsed.success || !reason) return fail(reply, 400, "identity.incident_invalid");
    const { startsAt, endsAt, scope } = parsed.data;
    if (endsAt !== null && Date.parse(endsAt) < Date.parse(startsAt))
      return fail(reply, 400, "identity.incident_invalid");
    const incident: Incident = {
      id: randomUUID(),
      state: endsAt === null ? "active" : "ended",
      startsAt,
      endsAt,
      scope,
      reason,
    };
    await record(admin, "incident.declared", null, incident);
    await emit("incident.declared", admin, { incidentId: incident.id, startsAt, endsAt, scope });
    return reply.code(201).send({ ok: true, data: { incident } });
  });

  app.get("/admin/incidents", async (req, reply) => {
    if (!adminId(req.headers)) return fail(reply, 403, "identity.forbidden");
    return { ok: true, data: { incidents: await incidents.list() } };
  });

  app.get("/admin/audit", async (req, reply) => {
    if (!adminId(req.headers)) return fail(reply, 403, "identity.forbidden");
    const query = parseAuditQuery(req.query);
    if (!query) return fail(reply, 400, "identity.audit_query_invalid");
    // Setting changes come from the records stored together with the values, so none is lost.
    const settingChanges = (await store.listSettingAudit(PLATFORM_SETTINGS_ID)).map((r) => ({
      id: r.id,
      actorId: r.actorId,
      action: "setting.changed",
      targetId: r.key,
      before: { key: r.key, value: r.before },
      after: { key: r.key, value: r.after },
      at: r.at,
    }));
    // Newest first, so a page holds the latest actions and `offset` walks back in time. Both
    // sources are oldest first: reversing before the stable sort puts the later write first.
    const all = [...(await incidents.listAudit()), ...settingChanges]
      .reverse()
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const entries = queryAudit(all, query);
    return { ok: true, data: { entries: entries.map(redactAuditEntry) } };
  });

  app.post("/admin/incidents/:id/end", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const before = await incidents.find((req.params as { id: string }).id);
    if (!before) return fail(reply, 404, "identity.incident_not_found");
    if (before.state !== "active") return fail(reply, 409, "identity.incident_not_active");
    const asked = (req.body as { endsAt?: unknown } | undefined)?.endsAt;
    const parsedEnd = asked === undefined ? undefined : IsoDateTimeSchema.safeParse(asked);
    if (parsedEnd && !parsedEnd.success) return fail(reply, 400, "identity.incident_invalid");
    const endsAt = parsedEnd?.data ?? now().toISOString();
    if (Date.parse(endsAt) < Date.parse(before.startsAt))
      return fail(reply, 400, "identity.incident_invalid");
    const after: Incident = { ...before, state: "ended", endsAt: new Date(endsAt).toISOString() };
    await record(admin, "incident.ended", before, after);
    await emit("incident.ended", admin, { incidentId: after.id, endsAt: after.endsAt as string });
    return { ok: true, data: { incident: after } };
  });

  app.post("/admin/incidents/:id/cancel", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const before = await incidents.find((req.params as { id: string }).id);
    if (!before) return fail(reply, 404, "identity.incident_not_found");
    if (before.state === "cancelled") return fail(reply, 409, "identity.incident_cancelled");
    const after: Incident = { ...before, state: "cancelled" };
    await record(admin, "incident.cancelled", before, after);
    await emit("incident.cancelled", admin, { incidentId: after.id });
    return { ok: true, data: { incident: after } };
  });

  /** An affected user (or an internal reader such as the weekly report) reads the reason. */
  app.get("/incidents/:id", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const incident = await incidents.find((req.params as { id: string }).id);
    if (!incident || !incidentCoversUser(incident, userId))
      return fail(reply, 404, "identity.incident_not_found");
    return { ok: true, data: { incident } };
  });

  // ---- Admin allowlist and sender map (spec 50 section 2) ----
  /** The entry is handed to the store with the change, so neither is kept without the other. */
  function adminChange(
    actor: string,
    action: string,
    targetId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
  ): AuditWrite {
    const entry = {
      id: randomUUID(),
      actorId: actor,
      action,
      targetId,
      before,
      after,
      at: now().toISOString(),
    };
    return { entry, write: () => incidents.addAudit(entry) };
  }

  const entryView = async (e: AllowlistEntryRecord) => {
    const user = await store.findUserByEmail(e.email);
    return {
      email: e.email,
      addedAt: e.addedAt,
      signedIn: user !== undefined,
      state: user?.state ?? null,
    };
  };

  // The follow-ups below run after the audited change is committed, so one can fail on its own.
  // Repeating the request finishes it, without a second audit entry.

  /** Revokes every session still live on the account and says how many there were. */
  async function endSessions(userId: string): Promise<number> {
    const live = (await store.listSessions(userId)).filter((s) => !s.revokedAt);
    for (const s of live) await store.revokeSession(s.id, now().toISOString());
    return live.length;
  }

  /** Restores the suspended account of a listed address; false when there is nothing to restore. */
  async function reactivateAccount(email: string): Promise<boolean> {
    const account = await store.findUserByEmail(email);
    if (account?.state !== "suspended") return false;
    // Before the restore: a session left live by a failed removal would be accepted again.
    await endSessions(account.id);
    // Active, or onboarding when setup was never finished.
    await store.saveUser({
      ...account,
      state: account.activatedEventAt ? "active" : "onboarding",
    });
    return true;
  }

  /** Suspends the account and ends its sessions; false when there is nothing left to do. */
  async function suspendAccount(email: string): Promise<boolean> {
    const account = await store.findUserByEmail(email);
    if (!account) return false;
    const suspend = account.state !== "suspended";
    if (suspend) await store.saveUser({ ...account, state: "suspended" });
    const ended = await endSessions(account.id);
    if (!suspend && ended === 0) return false;
    await emit("user.suspended", account.id, {});
    return true;
  }

  app.get("/admin/allowlist", async (req, reply) => {
    if (!adminId(req.headers)) return fail(reply, 403, "identity.forbidden");
    const all = await store.listAllowlist();
    return { ok: true, data: { entries: await Promise.all(all.map(entryView)) } };
  });

  app.post("/admin/allowlist", async (req, reply) => {
    if (req.headers["x-user-role"] !== "admin") return fail(reply, 403, "identity.forbidden");
    const admin = callerId(req.headers);
    if (!admin) return fail(reply, 401, "identity.unauthenticated");
    const body = AddAllowlistEntryRequestSchema.safeParse({
      email: String((req.body as { email?: unknown } | undefined)?.email ?? "")
        .trim()
        .toLowerCase(),
    });
    if (!body.success) return fail(reply, 400, "identity.invalid_email");
    const email = body.data.email;
    const listed = await store.findAllowlistEntry(email);
    if (listed) {
      if (await reactivateAccount(email)) await emit("allowlist.added", admin, { email });
      return { ok: true, data: { entry: await entryView(listed) } };
    }
    if ((await store.countAllowlist()) >= (await setting("identity.max_users")))
      return fail(reply, 403, "identity.user_limit_reached");
    // An account at an unlisted address was removed, perhaps only in part. Its old sessions end
    // before the address is listed, so a failure here leaves it unlisted.
    const account = await store.findUserByEmail(email);
    if (account) await endSessions(account.id);
    const entry: AllowlistEntryRecord = { email, addedBy: admin, addedAt: now().toISOString() };
    const added = adminChange(admin, "allowlist.added", email, null, { email });
    if (!(await store.insertAllowlistEntry(entry, added))) {
      const winner = await store.findAllowlistEntry(email);
      return { ok: true, data: { entry: winner ? await entryView(winner) : null } };
    }
    // Adding an address again restores a suspended account.
    await reactivateAccount(email);
    await emit("allowlist.added", admin, { email });
    return reply.code(201).send({ ok: true, data: { entry: await entryView(entry) } });
  });

  app.delete("/admin/allowlist/:email", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const email = decodeURIComponent((req.params as { email: string }).email)
      .trim()
      .toLowerCase();
    if (bootstrap && email === bootstrap) return fail(reply, 409, "identity.first_admin_protected");
    const removed = adminChange(admin, "allowlist.removed", email, { email }, null);
    const deleted = await store.deleteAllowlistEntry(email, removed);
    // Removing an address suspends its account in any state and ends its sessions.
    const suspended = await suspendAccount(email);
    if (!deleted && !suspended) return fail(reply, 404, "identity.allowlist_entry_not_found");
    await emit("allowlist.removed", admin, { email });
    return { ok: true, data: { entry: { email } } };
  });

  // ---- Feature flags per user (spec 50 section 2) ----
  const featureFlags = deps.featureFlagStore ?? createFeatureFlagStore();

  /** Admin switch. Readers query live, so a change applies on the next request. */
  app.put("/admin/feature-flags", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const parsed = SetFeatureFlagRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "identity.feature_flag_invalid");
    const { userId, flag, enabled } = parsed.data;
    const was = (await featureFlags.get(userId, flag)) ?? true;
    const change = adminChange(
      admin,
      "feature_flag.changed",
      userId,
      { flag, enabled: was },
      { flag, enabled },
    );
    await featureFlags.set(userId, flag, enabled, change);
    await emit("feature_flag.changed", userId, { flag, enabled });
    return { ok: true, data: { flag: { userId, flag, enabled } } };
  });

  /** Query for other services and the web: may this caller use the feature now? */
  app.get("/feature-flags/:flag/check", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const flag = FeatureFlagSchema.safeParse((req.params as { flag?: string }).flag);
    if (!flag.success) return fail(reply, 400, "identity.feature_flag_invalid");
    const enabled = (await featureFlags.get(userId, flag.data)) ?? true;
    return {
      ok: true,
      data: {
        flag: flag.data,
        enabled,
        ...(enabled ? {} : { noticeKey: featureDisabledNoticeKey(flag.data) }),
      },
    };
  });

  app.get("/feature-flags", async (req, reply) => {
    const userId = callerId(req.headers);
    if (!userId) return fail(reply, 401, "identity.unauthenticated");
    const stored = await featureFlags.list(userId);
    const flags = Object.fromEntries(FeatureFlagSchema.options.map((f) => [f, stored[f] ?? true]));
    const notices = FeatureFlagSchema.options
      .filter((f) => flags[f] === false)
      .map(featureDisabledNoticeKey);
    return { ok: true, data: { flags, notices } };
  });

  /** Read by ingest and by users choosing their bank; any identified caller. */
  app.get("/sender-map", async (req, reply) => {
    if (!callerId(req.headers)) return fail(reply, 401, "identity.unauthenticated");
    return { ok: true, data: { entries: await senderMap.list() } };
  });

  app.put("/admin/sender-map", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const parsed = SenderMapEntryRequestSchema.safeParse(req.body);
    if (!parsed.success) return fail(reply, 400, "identity.sender_map_invalid");
    const entry: SenderMapEntry = {
      senderKey: parsed.data.senderKey.trim(),
      senderAddress: parsed.data.senderAddress.trim().toLowerCase(),
      dkimDomain: parsed.data.dkimDomain.trim().toLowerCase(),
    };
    if (!entry.senderKey || !entry.senderAddress || !entry.dkimDomain)
      return fail(reply, 400, "identity.sender_map_invalid");
    const before = await senderMap.find(entry.senderKey);
    const saved = adminChange(admin, "sender_map.saved", entry.senderKey, before ?? null, {
      ...entry,
    });
    await senderMap.save(entry, saved);
    await emit("sender_map.changed", admin, {
      senderKey: entry.senderKey,
      removed: false,
      on: now().toISOString().slice(0, 10),
    });
    return before
      ? { ok: true, data: { entry } }
      : reply.code(201).send({ ok: true, data: { entry } });
  });

  app.delete("/admin/sender-map/:senderKey", async (req, reply) => {
    const admin = adminId(req.headers);
    if (!admin) return fail(reply, 403, "identity.forbidden");
    const key = (req.params as { senderKey: string }).senderKey;
    const before = await senderMap.find(key);
    if (!before) return fail(reply, 404, "identity.sender_map_not_found");
    await senderMap.remove(key, adminChange(admin, "sender_map.removed", key, { ...before }, null));
    await emit("sender_map.changed", admin, {
      senderKey: key,
      removed: true,
      on: now().toISOString().slice(0, 10),
    });
    return { ok: true, data: { removed: key } };
  });

  return app;
}
