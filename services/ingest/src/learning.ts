import { aiEvents, SETTINGS, type EventEnvelope } from "@my-wife/contracts";
import { publishOwed, saveAndPublish } from "./outbox";
import { IdentityUnavailableError } from "./identity-client";
import { answerTestCheck } from "./test-check";
import { assertTransition } from "./receipt-state";
import { withRefLock } from "./ref-lock";
import type { PipelineDeps } from "./pipeline";
import { USER_REJECTED, type ReceiptRecord } from "./store";
import {
  llmReadAttempts,
  READ_REQUESTED_UNANNOUNCED,
  stepAt,
  withSteps,
  type StepRecord,
} from "./unknown-pipeline";
import {
  parseAmountVnd,
  toUtcIso,
  valuesOf,
  verifyEvidence,
  type ParsedFields,
  type RawEvidence,
  type TemplateParser,
} from "./templates";

/** Template learning (spec 11, sections 2.5 and 3). Pure rules plus small store calls. */

/** Parser data generated from one verified LLM read: label names, never code. */
export type ParserData = {
  amountLabel: string;
  direction: "in" | "out";
  refLabel: string;
  timeLabel: string;
  accountLabel: string;
  memoLabel?: string;
  /** Local bank time offset from UTC, in minutes. */
  utcOffsetMinutes: number;
};

export type LearnedTemplate = {
  id: string;
  userId: string;
  senderKey: string;
  fingerprint: string;
  state: "learning" | "trusted";
  version: number;
  parserData: ParserData;
  /** Consecutive parser reads that passed verification. */
  matchCount: number;
  /** Consecutive parser failures. */
  failureCount: number;
  /** Earlier parser versions, kept for audit. */
  history: { version: number; parserData: ParserData }[];
};

export interface TemplateStore {
  find(userId: string, senderKey: string, fingerprint: string): Promise<LearnedTemplate | null>;
  save(template: LearnedTemplate): Promise<void>;
}

export class MemoryTemplateStore implements TemplateStore {
  private readonly items = new Map<string, LearnedTemplate>();
  private static key(u: string, s: string, f: string) {
    return `${u}|${s}|${f}`;
  }
  async find(userId: string, senderKey: string, fingerprint: string) {
    const t = this.items.get(MemoryTemplateStore.key(userId, senderKey, fingerprint));
    return t ? structuredClone(t) : null;
  }
  async save(t: LearnedTemplate) {
    this.items.set(
      MemoryTemplateStore.key(t.userId, t.senderKey, t.fingerprint),
      structuredClone(t),
    );
  }
}

export type LearningDeps = { templates: TemplateStore };

/** The verified read of a mail, kept on the receipt until the user confirms it. */
export type VerifiedRead = {
  fields: ParsedFields;
  raw: RawEvidence;
  parserData: ParserData;
  confidence: number;
};

export type LearningSettings = {
  confidenceFloor: number;
  promotionMatches: number;
  demotionFailures: number;
  firstConfirmation: boolean;
};

/**
 * The user's own settings, then the service's, then the registry default; never a literal
 * here. A read of the user's settings that fails throws: defaults are not assumed for them.
 */
export async function learningSettings(
  deps: PipelineDeps,
  userId: string,
): Promise<LearningSettings> {
  const own = (await deps.userLearningSettings?.(userId)) ?? {};
  const s = deps.settings;
  return {
    confidenceFloor:
      own.confidenceFloor ??
      s.llmConfidenceFloor ??
      SETTINGS["ingest.llm_confidence_floor"].default,
    promotionMatches:
      own.promotionMatches ??
      s.templatePromotionMatches ??
      SETTINGS["ingest.template_promotion_matches"].default,
    demotionFailures:
      own.demotionFailures ??
      s.templateDemotionFailures ??
      SETTINGS["ingest.template_demotion_failures"].default,
    firstConfirmation:
      own.firstConfirmation ??
      s.templateFirstConfirmation ??
      SETTINGS["ingest.template_first_confirmation"].default,
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** "26/11/2026 10:15:30" for an ISO time with an explicit offset; null without one. */
function localWallTime(iso: string): { text: string; offsetMinutes: number } | null {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(iso);
  if (!m || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(iso)) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const offsetMinutes = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  const d = new Date(ms + offsetMinutes * 60_000);
  const text = `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(
    d.getUTCHours(),
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return { text, offsetMinutes };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The integer written in the mail as a whole number: plain, or grouped with "," or ".". */
function amountAppears(amount: number, body: string): boolean {
  const plain = String(amount);
  const grouped = plain.replace(/\B(?=(\d{3})+(?!\d))/g, "{sep}");
  const forms = new Set([
    plain,
    grouped.replace(/\{sep\}/g, ","),
    grouped.replace(/\{sep\}/g, "."),
  ]);
  return [...forms].some((f) =>
    new RegExp(`(?<![\\d])(?<![\\d][.,])${escapeRe(f)}(?![\\d])(?![.,]\\d)`).test(body),
  );
}

/** Whether the reference is written in the mail as a whole token. */
export const refAppears = (ref: string, body: string) =>
  new RegExp(`(?<![A-Za-z0-9])${escapeRe(ref)}(?![A-Za-z0-9])`).test(body);

export type LlmReadVerdict = { ok: true; read: VerifiedRead } | { ok: false; reason: string };

const VND_SUFFIX = /\s*VND$/;

/**
 * Verifies what the model proposed against the mail. The amount, reference and time must
 * appear verbatim in the body and the confidence must reach the floor. The booked fields are
 * then read again by a generated parser, so the model's values are never stored directly.
 */
export function verifyLlmRead(input: {
  fields: Record<string, unknown> | null;
  confidence: number;
  body: string;
  confidenceFloor: number;
}): LlmReadVerdict {
  const { fields, body } = input;
  const no = (reason: string): LlmReadVerdict => ({ ok: false, reason });
  if (!fields) return no("no_fields");
  if (!(input.confidence >= input.confidenceFloor)) return no("low_confidence");

  const amount = fields.amountVnd;
  const reference = fields.reference;
  const occurredAt = fields.occurredAt;
  const tail = fields.accountTail;
  const direction = fields.direction;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0)
    return no("amount_invalid");
  if (typeof reference !== "string" || reference.length === 0) return no("reference_missing");
  if (typeof occurredAt !== "string") return no("time_missing");
  if (typeof tail !== "string" || !/^\d{3,}$/.test(tail)) return no("account_missing");
  if (direction !== "in" && direction !== "out") return no("direction_invalid");
  if ((fields.currency ?? "VND") !== "VND") return no("currency_unsupported");

  if (!amountAppears(amount, body)) return no("amount_not_verbatim");
  if (!refAppears(reference, body)) return no("reference_not_verbatim");
  const wall = localWallTime(occurredAt);
  if (!wall) return no("time_offset_missing");
  if (!body.includes(wall.text)) return no("time_not_verbatim");

  // Generate the parser (data) from the lines the facts were found on, then re-read the mail.
  const values = valuesOf(body);
  const labelWhere = (test: (v: string) => boolean) => [...values].find(([, v]) => test(v))?.[0];
  const amountLabel = labelWhere((v) => parseAmountVnd(v.replace(VND_SUFFIX, "")) === amount);
  const refLabel = labelWhere((v) => v === reference);
  const timeLabel = labelWhere((v) => v === wall.text);
  const accountLabel = labelWhere((v) => /(\d{3,})$/.exec(v)?.[1] === tail);
  const memo = fields.memo;
  const memoLabel =
    typeof memo === "string" && memo.length > 0 ? labelWhere((v) => v === memo) : undefined;
  if (!amountLabel || !refLabel || !timeLabel || !accountLabel) return no("parser_unsupported");

  const parserData: ParserData = {
    amountLabel,
    direction,
    refLabel,
    timeLabel,
    accountLabel,
    ...(memoLabel ? { memoLabel } : {}),
    utcOffsetMinutes: wall.offsetMinutes,
  };
  const reread = parserFromData("probe", 1, parserData).parse(body);
  if (
    !reread.ok ||
    reread.fields.amountVnd !== amount ||
    reread.fields.bankTransactionRef !== reference ||
    reread.fields.bankAccountHint !== tail ||
    reread.fields.direction !== direction ||
    reread.fields.occurredAt !== new Date(Date.parse(occurredAt)).toISOString() ||
    !verifyEvidence(reread.raw, body)
  )
    return no("parser_mismatch");
  return {
    ok: true,
    read: { fields: reread.fields, raw: reread.raw, parserData, confidence: input.confidence },
  };
}

/** Interprets parser data: a pure function of the mail body. */
export function parserFromData(id: string, version: number, data: ParserData): TemplateParser {
  return {
    id,
    version,
    parse(body) {
      const v = valuesOf(body);
      const fail = (reason: string) => ({ ok: false as const, reason });
      const amountText = (v.get(data.amountLabel) ?? "").replace(VND_SUFFIX, "");
      const amountVnd = parseAmountVnd(amountText);
      if (amountVnd === null) return fail("amount");
      const ref = v.get(data.refLabel) ?? "";
      if (!/^[A-Za-z0-9]{4,40}$/.test(ref)) return fail("ref");
      const timeText = v.get(data.timeLabel) ?? "";
      const occurredAt = toUtcIso(timeText, data.utcOffsetMinutes);
      if (!occurredAt) return fail("time");
      const hint = /(\d{3,})$/.exec(v.get(data.accountLabel) ?? "")?.[1];
      if (!hint) return fail("account");
      return {
        ok: true as const,
        raw: { amount: amountText, ref, time: timeText },
        fields: {
          bankTransactionRef: ref,
          bankAccountHint: hint,
          direction: data.direction,
          amountVnd,
          currency: "VND",
          counterparty: null,
          memo: data.memoLabel ? (v.get(data.memoLabel) ?? "") : "",
          occurredAt,
        },
      };
    },
  };
}

function envelope(
  deps: PipelineDeps,
  userId: string,
  now: Date,
  type: EventEnvelope["type"],
  payload: unknown,
): EventEnvelope {
  return {
    id: deps.newId(),
    type,
    occurredAt: now.toISOString(),
    userId,
    schemaVersion: 1,
    payload,
  } as EventEnvelope;
}

function emitter(deps: PipelineDeps, userId: string, now: Date) {
  return (type: EventEnvelope["type"], payload: unknown) =>
    deps.publish(envelope(deps, userId, now, type, payload));
}

/**
 * One change at a time per template: the read of its latest state and the save of the next one
 * must not interleave with another mail of the same layout. `ingest` runs as a single process.
 */
function withTemplateLock<T>(
  userId: string,
  senderKey: string,
  fingerprint: string,
  work: () => Promise<T>,
): Promise<T> {
  return withRefLock(userId, `template\u0000${senderKey}\u0000${fingerprint}`, work);
}

/** A parser read that passed verification. Promotes a learning template at the Nth match. */
export function recordMatch(
  deps: PipelineDeps,
  tpl: LearnedTemplate,
  settings: LearningSettings,
  now: Date,
): Promise<void> {
  return withTemplateLock(tpl.userId, tpl.senderKey, tpl.fingerprint, () =>
    applyMatch(deps, tpl, settings, now),
  );
}

async function applyMatch(
  deps: PipelineDeps,
  seen: LearnedTemplate,
  settings: LearningSettings,
  now: Date,
): Promise<void> {
  const learning = deps.learning;
  if (!learning) return;
  const tpl =
    (await learning.templates.find(seen.userId, seen.senderKey, seen.fingerprint)) ?? seen;
  const next: LearnedTemplate = { ...tpl, failureCount: 0 };
  let promoted = false;
  if (tpl.state === "learning") {
    next.matchCount = tpl.matchCount + 1;
    if (next.matchCount >= settings.promotionMatches) {
      next.state = "trusted";
      promoted = true;
    }
  }
  await learning.templates.save(next);
  if (promoted)
    await emitter(
      deps,
      tpl.userId,
      now,
    )("template.promoted", {
      templateId: tpl.id,
      version: tpl.version,
    });
}

/** A parser read that failed. Resets a learning counter; demotes a trusted template. */
export function recordFailure(
  deps: PipelineDeps,
  tpl: LearnedTemplate,
  settings: LearningSettings,
  now: Date,
): Promise<void> {
  return withTemplateLock(tpl.userId, tpl.senderKey, tpl.fingerprint, () =>
    applyFailure(deps, tpl, settings, now),
  );
}

async function applyFailure(
  deps: PipelineDeps,
  seen: LearnedTemplate,
  settings: LearningSettings,
  now: Date,
): Promise<void> {
  const learning = deps.learning;
  if (!learning) return;
  const tpl =
    (await learning.templates.find(seen.userId, seen.senderKey, seen.fingerprint)) ?? seen;
  const next: LearnedTemplate = { ...tpl, matchCount: 0 };
  let demoted = false;
  if (tpl.state === "trusted") {
    next.failureCount = tpl.failureCount + 1;
    if (next.failureCount >= settings.demotionFailures) {
      next.state = "learning";
      next.failureCount = 0;
      next.version = tpl.version + 1;
      next.history = [...tpl.history, { version: tpl.version, parserData: tpl.parserData }];
      demoted = true;
    }
  }
  await learning.templates.save(next);
  if (demoted)
    await emitter(
      deps,
      tpl.userId,
      now,
    )("template.demoted", {
      templateId: tpl.id,
      version: next.version,
    });
}

/**
 * Consumer of `ai.template_read_result`. A read that fails verification leaves the receipt in
 * `needs_confirmation`, books nothing and announces it again so the anomaly stays open.
 */
export async function handleTemplateReadResult(
  deps: PipelineDeps,
  event: EventEnvelope,
  now: Date,
): Promise<void> {
  if (event.type !== "ai.template_read_result") return;
  const { receiptId, fields, confidence } = event.payload as {
    receiptId: string;
    fields: Record<string, unknown> | null;
    confidence: number;
  };
  const record = await deps.store.findById(receiptId);
  if (
    !record ||
    record.userId !== event.userId ||
    record.state !== "needs_confirmation" ||
    !record.mail ||
    record.llmRead
  )
    return;
  // The mail itself was read as a test transaction since this copy arrived.
  if (record.messageId) {
    const seen = await deps.store.findByMessageId(record.userId, record.messageId);
    if (seen?.testRead && seen.id !== record.id) {
      await publishOwed(deps, seen);
      await saveDuplicate(deps, record, stepAt("deduplicate_message", "duplicate", now));
      return;
    }
  }
  // Read before anything is decided or written.
  const settings = await learningSettings(deps, record.userId);
  const verdict = verifyLlmRead({
    fields,
    confidence,
    body: record.mail.body,
    confidenceFloor: settings.confidenceFloor,
  });
  const received = stepAt("read", "received", now);
  const unknown = () =>
    envelope(deps, record.userId, now, "receipt.unknown", {
      receiptId,
      templateFingerprint: record.fingerprint ?? "unknown",
      sender: record.senderKey ?? record.sender ?? "unknown",
    });
  if (!verdict.ok) {
    const attempts = (record.readAttempts ?? 0) + 1;
    const verify = stepAt("verify", verdict.reason, now);
    if (attempts >= llmReadAttempts(deps.settings.llmReadAttempts)) {
      // Verification failed too often: nothing is booked and the anomaly inbox keeps the mail.
      assertTransition(record.state, "failed");
      await saveAndPublish(
        deps,
        withSteps(
          { ...record, state: "failed" as const, readAttempts: attempts },
          received,
          verify,
        ),
        envelope(deps, record.userId, now, "receipt.failed", {
          receiptId,
          reason: verdict.reason,
        }),
      );
      return;
    }
    // Announced also while a test check is waiting: no second read is requested, so holding it
    // would leave no trace. Without verified facts `budget` cannot ask about it or book it.
    const unread = withSteps({ ...record, readAttempts: attempts }, received, verify);
    await saveAndPublish(deps, unread, unknown());
    return;
  }
  // Step 6: the bank reference may already be booked, or read as the test, from another mail.
  const ref = verdict.read.fields.bankTransactionRef;
  const isTest = await withRefLock(record.userId, ref, async (): Promise<boolean | null> => {
    const seen =
      (await deps.store.findTestReadByRef(record.userId, ref)) ??
      (await deps.store.findParsedByRef(record.userId, ref));
    if (seen) {
      await publishOwed(deps, seen);
      await saveDuplicate(
        deps,
        { ...record, bankTransactionRef: ref },
        received,
        stepAt("verify", "pass", now),
        stepAt("deduplicate_reference", "duplicate", now),
      );
      return null;
    }
    // A verified read replaces the earlier failure: nothing older is announced any more.
    const { pendingEvent: _stale, ...current } = record;
    const verified = withSteps(
      { ...current, llmRead: verdict.read },
      received,
      stepAt("verify", "pass", now),
      stepAt("deduplicate_reference", "pass", now),
      stepAt("learn", "parser_generated", now),
    );
    // A test receipt is only read: it keeps the verified fields and waits for the user.
    const answered =
      record.senderKey !== undefined &&
      (await answerTestCheck(
        deps,
        (type, payload) => envelope(deps, record.userId, now, type, payload),
        {
          userId: record.userId,
          senderKey: record.senderKey,
          accountTail: verdict.read.fields.bankAccountHint,
          memo: verdict.read.fields.memo,
          receivedAt: new Date(record.receivedAt),
          readAt: now,
        },
        { record: { ...verified, bankTransactionRef: ref }, undo: record },
      ));
    if (answered) return true;
    // Unknown spend held back for a test check that this receipt turned out not to answer. It
    // is owed only while the user has yet to confirm: otherwise the receipt is booked at once.
    const owed =
      settings.firstConfirmation &&
      record.steps?.some((s) => s.outcome === READ_REQUESTED_UNANNOUNCED);
    if (owed) await saveAndPublish(deps, verified, unknown());
    else await deps.store.save(verified);
    return false;
  });
  if (isTest === false && !settings.firstConfirmation)
    await confirmTemplateRead(deps, record.userId, receiptId, now);
}

/** Closes a waiting receipt as a repeat: nothing of it is booked, asked or kept owed. */
async function saveDuplicate(
  deps: PipelineDeps,
  record: ReceiptRecord,
  ...steps: StepRecord[]
): Promise<void> {
  assertTransition(record.state, "duplicate");
  const { mail: _mail, pendingEvent: _stale, ...rest } = record;
  await deps.store.save(withSteps({ ...rest, state: "duplicate" as const }, ...steps));
}

/**
 * One `ai.template_read_result` message as `ai` publishes it: a name and a payload. The user is
 * the owner of the receipt that ingest itself stored, never taken from the message.
 */
export async function handleTemplateReadMessage(
  deps: PipelineDeps,
  message: unknown,
  now: Date,
  onDeferred?: (info: { receiptId: string }) => void,
): Promise<void> {
  const { name, payload } = (message ?? {}) as { name?: unknown; payload?: unknown };
  if (name !== "ai.template_read_result") return;
  const parsed = aiEvents["ai.template_read_result"].safeParse(payload);
  if (!parsed.success) return;
  const record = await deps.store.findById(parsed.data.receiptId);
  if (!record) return;
  try {
    await handleTemplateReadResult(
      deps,
      { type: name, userId: record.userId, payload: parsed.data } as EventEnvelope,
      now,
    );
  } catch (err) {
    if (!(err instanceof IdentityUnavailableError)) throw err;
    await deferTemplateRead(deps, record, now);
    // The receipt id only: the mail and the model's fields are never logged.
    onDeferred?.({ receiptId: record.id });
  }
}

/**
 * The user's settings could not be read, so the model's answer cannot be checked yet. It is
 * not kept: the read is requested again through the event outbox, which is retried until it is
 * published, and the answer is handled once identity answers. No new mail is needed.
 */
async function deferTemplateRead(
  deps: PipelineDeps,
  record: ReceiptRecord,
  now: Date,
): Promise<void> {
  if (record.state !== "needs_confirmation" || !record.mail || record.llmRead) return;
  if (record.pendingEvent) return;
  const owing = {
    ...record,
    pendingEvent: envelope(deps, record.userId, now, "template.read_requested", {
      receiptId: record.id,
      templateFingerprint: record.fingerprint ?? "unknown",
    }),
  };
  await deps.store.save(owing);
  try {
    await publishOwed(deps, owing);
  } catch {
    // Stays owed; the periodic retry publishes it.
  }
}

export type ConfirmResult =
  { ok: true } | { ok: false; code: "not_found" | "no_verified_read" | "duplicate_ref" };

/** One decision at a time per receipt: a confirm and a reject must not interleave. */
const deciding = <T>(userId: string, receiptId: string, work: () => Promise<T>) =>
  withRefLock(userId, `receipt:${receiptId}`, work);

export type RejectResult = { ok: true } | { ok: false; code: "not_found" | "no_verified_read" };

/**
 * The user rejects the first read: nothing is announced or booked and no template is learned.
 * The verified facts are dropped, so nothing can read or confirm them later.
 */
export async function rejectTemplateRead(
  deps: PipelineDeps,
  userId: string,
  receiptId: string,
  now: Date,
): Promise<RejectResult> {
  return deciding<RejectResult>(userId, receiptId, async () => {
    const record = await deps.store.findById(receiptId);
    if (!record || record.userId !== userId) return { ok: false, code: "not_found" };
    if (record.state === "rejected" && record.rejectReason === USER_REJECTED) return { ok: true };
    if (!record.llmRead || record.state !== "needs_confirmation")
      return { ok: false, code: "no_verified_read" };
    assertTransition(record.state, "rejected");
    // That a test check was answered stays true; any other event still owed is dropped.
    if (record.testRead) await publishOwed(deps, record);
    const { llmRead: _read, mail: _mail, pendingEvent: _stale, ...rest } = record;
    await deps.store.save(
      withSteps(
        { ...rest, state: "rejected" as const, rejectReason: USER_REJECTED },
        stepAt("emit", "rejected_by_user", now),
      ),
    );
    return { ok: true };
  });
}

/** The user confirms the first read: the receipt is booked and the template starts learning. */
export async function confirmTemplateRead(
  deps: PipelineDeps,
  userId: string,
  receiptId: string,
  now: Date,
): Promise<ConfirmResult> {
  return deciding(userId, receiptId, () => confirmRead(deps, userId, receiptId, now));
}

async function confirmRead(
  deps: PipelineDeps,
  userId: string,
  receiptId: string,
  now: Date,
): Promise<ConfirmResult> {
  let record = await deps.store.findById(receiptId);
  if (!record || record.userId !== userId) return { ok: false, code: "not_found" };
  // The announcement of a test read still owed must not be replaced by the booking.
  if (record.testRead && record.state === "needs_confirmation" && record.pendingEvent) {
    await publishOwed(deps, record);
    const { pendingEvent: _sent, ...published } = record;
    record = published;
  }
  // Confirmed before, but the announcement failed: confirming again sends it.
  if (record.state === "parsed" && record.pendingEvent) {
    await publishOwed(deps, record);
    return { ok: true };
  }
  const read = record.llmRead;
  if (!read || record.state !== "needs_confirmation" || !deps.learning)
    return { ok: false, code: "no_verified_read" };
  const ref = read.fields.bankTransactionRef;
  const test = await deps.store.findTestReadByRef(userId, ref);
  if ((test && test.id !== receiptId) || (await deps.store.findParsedByRef(userId, ref)))
    return { ok: false, code: "duplicate_ref" };
  assertTransition(record.state, "parsed");

  if (record.senderKey && record.fingerprint) {
    const learning = deps.learning;
    const { senderKey, fingerprint } = record;
    // Two receipts of one new layout confirmed together must share one template row.
    const tpl = await withTemplateLock(userId, senderKey, fingerprint, async () => {
      const existing = await learning.templates.find(userId, senderKey, fingerprint);
      const next: LearnedTemplate = existing
        ? {
            ...existing,
            parserData: read.parserData,
            matchCount: 0,
            failureCount: 0,
            state: "learning",
          }
        : {
            id: deps.newId(),
            userId,
            senderKey,
            fingerprint,
            state: "learning",
            version: 1,
            parserData: read.parserData,
            matchCount: 0,
            failureCount: 0,
            history: [],
          };
      await learning.templates.save(next);
      return next;
    });
    await finishConfirmed(deps, record, tpl, now);
  } else {
    return { ok: false, code: "no_verified_read" };
  }
  return { ok: true };
}

async function finishConfirmed(
  deps: PipelineDeps,
  record: ReceiptRecord,
  tpl: LearnedTemplate,
  now: Date,
): Promise<void> {
  const read = record.llmRead as VerifiedRead;
  const { mail: _mail, llmRead: _read, pendingEvent: _stale, ...rest } = record;
  await saveAndPublish(
    deps,
    withSteps(
      {
        ...rest,
        state: "parsed" as const,
        fields: read.fields,
        bankTransactionRef: read.fields.bankTransactionRef,
        templateId: tpl.id,
        templateVersion: tpl.version,
        source: "llm" as const,
      },
      stepAt("emit", "receipt.parsed", now),
    ),
    envelope(deps, record.userId, now, "receipt.parsed", {
      receiptId: record.id,
      ...read.fields,
      source: "llm",
      templateId: tpl.id,
      templateVersion: tpl.version,
      confidence: read.confidence,
      fxProvisional: false,
    }),
  );
}
