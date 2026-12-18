import { simpleParser } from "mailparser";
import { SETTINGS, type EventEnvelope, type ReceiptState } from "@my-wife/contracts";
import type { BankMailStore } from "./bank-mail";
import { domainAligned, type DkimVerdict, type DkimVerifier } from "./dkim";
import {
  extractCode,
  extractLink,
  GMAIL_FORWARDING_SENDERS,
  isForwardingSubject,
  type ForwardingSender,
  type ForwardingStore,
} from "./forwarding";
import { soleFromAddress } from "./from-header";
import {
  learningSettings,
  parserFromData,
  recordFailure,
  recordMatch,
  refAppears,
  type LearningDeps,
  type LearningSettings,
} from "./learning";
import { publishOwed, saveAndPublish } from "./outbox";
import { assertTransition } from "./receipt-state";
import { withRefLock } from "./ref-lock";
import { answerTestCheck, mayBeTestReceipt } from "./test-check";
import type { IngestStore, ReceiptRecord } from "./store";
import { fingerprintTemplate, verifyEvidence, type RegisteredTemplate } from "./templates";
import { READ_REQUESTED_UNANNOUNCED, stepAt, withSteps } from "./unknown-pipeline";

export type SenderMapEntry = { senderKey: string; senderAddress: string; dkimDomain: string };

export type SenderMapSource = SenderMapEntry[] | ((userId: string) => Promise<SenderMapEntry[]>);

export const loadSenderMap = async (source: SenderMapSource, userId: string) =>
  typeof source === "function" ? source(userId) : source;

export type PipelineDeps = {
  store: IngestStore;
  verifyDkim: DkimVerifier;
  /** Resolves the token of `u-<token>@in.<domain>`; null when no such address exists. */
  users: {
    resolve(token: string): Promise<{
      userId: string;
      emailConsent: boolean;
      /** The user's `ingest.hold_match_window_hours`; the service default applies when absent. */
      holdMatchWindowHours?: number;
    } | null>;
  };
  /** The admin's sender map; a function reads it as it is when the mail of a user arrives. */
  senderMap: SenderMapSource;
  templates: RegisteredTemplate[];
  publish: (event: EventEnvelope) => Promise<void>;
  newId: () => string;
  /** `ingest.max_email_bytes` (admin) and `ingest.hold_match_window_hours` (user). */
  settings: {
    maxEmailBytes: number;
    holdMatchWindowHours: number;
    /** `ingest.forward_confirmation_ttl_hours` (admin); the registry default applies when absent. */
    forwardConfirmationTtlHours?: number;
    /** `ingest.llm_confidence_floor`, `ingest.template_*`; registry defaults apply when absent. */
    llmConfidenceFloor?: number;
    templatePromotionMatches?: number;
    templateDemotionFailures?: number;
    templateFirstConfirmation?: boolean;
    /** Failed verifications of model reads before a receipt is `failed`; default 2. */
    llmReadAttempts?: number;
    /** `ingest.test_read_timeout_minutes`; the registry default applies when absent. */
    testReadTimeoutMinutes?: number;
  };
  /** Template learning; without it an unknown layout only waits for the user (no LLM read). */
  learning?: LearningDeps;
  /** The user's own template and confidence settings; what it leaves out uses `settings`. */
  userLearningSettings?: (userId: string) => Promise<Partial<LearningSettings>>;
  /** Where a pending Gmail forwarding confirmation is kept for the user to see. */
  forwarding?: ForwardingStore;
  /** Senders of the Gmail forwarding confirmation; defaults to Gmail's own sender. */
  forwardingSenders?: ForwardingSender[];
  /** Bank-mail settings; with it a receipt can answer a waiting test-transaction check. */
  bankMail?: BankMailStore;
  /** The user's `ingest.test_read_timeout_minutes`; the service setting applies when absent. */
  testReadTimeout?: (userId: string) => Promise<number | undefined>;
};

export type InboundMail = {
  toAddress: string;
  raw: Buffer;
  /** Size the sender declared; only an optimisation, the decoded size is still checked. */
  declaredSizeBytes?: number;
};

export type InboundOutcome =
  { state: "unknown_address" } | { state: ReceiptState; receiptId: string; reason?: string };

function tokenOf(address: string): string | null {
  // Routed recipients may carry a display name, angle brackets or upper case.
  const angle = /<([^<>]*)>/.exec(address);
  const m = /^u-([A-Za-z0-9_-]+)@/i.exec((angle?.[1] ?? address).trim());
  return m?.[1] ?? null;
}

const HOUR_MS = 3_600_000;
const withinWindow = (a: string, b: string, hours: number) =>
  Math.abs(Date.parse(a) - Date.parse(b)) <= hours * HOUR_MS;

const stripTags = (html: string) => html.replace(/<[^>]*>/g, "\n");

/** Sender, subject and text body as the pipeline reads them. */
async function readMail(raw: Buffer) {
  const parsed = await simpleParser(raw);
  return {
    parsed,
    from: parsed.from?.value[0]?.address?.toLowerCase() ?? null,
    subject: parsed.subject ?? "",
    body: parsed.text ?? (typeof parsed.html === "string" ? stripTags(parsed.html) : ""),
  };
}

/** The template fingerprint of a mail; harnesses use it to register the layout of a sample. */
export async function fingerprintOfMail(raw: Buffer): Promise<string> {
  const { from, subject, body } = await readMail(raw);
  return fingerprintTemplate({ sender: from ?? "", subject, body });
}

/** Email content is untrusted data: it is only ever read for facts, never obeyed. */
export async function processInbound(
  mail: InboundMail,
  deps: PipelineDeps,
  now: Date,
): Promise<InboundOutcome> {
  const token = tokenOf(mail.toAddress);
  const user = token ? await deps.users.resolve(token) : null;
  if (!user) return { state: "unknown_address" };

  const receiptId = deps.newId();
  const envelope = (type: EventEnvelope["type"], payload: unknown) =>
    ({
      id: deps.newId(),
      type,
      occurredAt: now.toISOString(),
      userId: user.userId,
      schemaVersion: 1,
      payload,
    }) as EventEnvelope;
  const emit = (type: EventEnvelope["type"], payload: unknown) =>
    deps.publish(envelope(type, payload));

  // Rejected before anything is read or stored.
  const early = !user.emailConsent
    ? "no_consent"
    : Math.max(mail.raw.length, mail.declaredSizeBytes ?? 0) > deps.settings.maxEmailBytes
      ? "too_large"
      : null;
  if (early) {
    await emit("receipt.rejected", { receiptId, reason: early, sender: null });
    return { state: "rejected", receiptId, reason: early };
  }

  const { parsed, from, subject, body } = await readMail(mail.raw);
  // One sender or nothing: refused before any path, and neither mail nor receipt is stored.
  const sole = soleFromAddress(mail.raw);
  const listed = parsed.from?.value ?? [];
  if (sole === null || listed.length !== 1 || listed[0]?.group || from !== sole) {
    await emit("receipt.rejected", { receiptId, reason: "sender_unknown", sender: null });
    return { state: "rejected", receiptId, reason: "sender_unknown" };
  }
  /** The signature check must have read the same sender. */
  const sameSender = ({ headerFrom }: DkimVerdict) =>
    headerFrom === undefined || (headerFrom.length === 1 && headerFrom[0]?.toLowerCase() === sole);
  const messageId = parsed.messageId ?? null;

  const base: ReceiptRecord = {
    id: receiptId,
    userId: user.userId,
    state: "received",
    messageId,
    sender: from,
    sizeBytes: mail.raw.length,
    receivedAt: now.toISOString(),
    dkimResult: "none",
  };
  const finish = async (record: ReceiptRecord): Promise<InboundOutcome> => {
    await deps.store.save(record);
    return { state: record.state, receiptId, reason: record.rejectReason };
  };

  // Gmail forwarding confirmation: its own path, no bank template and no LLM.
  const forwardingSender =
    from && isForwardingSubject(subject)
      ? (deps.forwardingSenders ?? GMAIL_FORWARDING_SENDERS).find(
          (s) => s.senderAddress.toLowerCase() === from,
        )
      : undefined;
  if (from && forwardingSender) {
    const verdict = await deps.verifyDkim(mail.raw);
    if (
      verdict.result !== "pass" ||
      verdict.domain === null ||
      !sameSender(verdict) ||
      !domainAligned(verdict.domain, from, forwardingSender.dkimDomain)
    ) {
      await emit("receipt.rejected", { receiptId, reason: "dkim_invalid", sender: from });
      return finish({
        ...base,
        state: "rejected",
        dkimResult: verdict.result,
        rejectReason: "dkim_invalid",
      });
    }
    const authedMail = { ...base, dkimResult: "pass" as const };
    const code = extractCode(body);
    if (!code) {
      await emit("receipt.failed", { receiptId, reason: "forwarding_code_missing" });
      return finish({ ...authedMail, state: "failed" });
    }
    const ttlHours =
      deps.settings.forwardConfirmationTtlHours ??
      SETTINGS["ingest.forward_confirmation_ttl_hours"].default;
    const expiresAt = new Date(now.getTime() + ttlHours * HOUR_MS).toISOString();
    await deps.forwarding?.savePending(user.userId, {
      code,
      link: extractLink(body, forwardingSender.dkimDomain),
      expiresAt,
    });
    await emit("forwarding.confirmation_received", { code, expiresAt });
    return finish(authedMail);
  }

  // 1. Authenticate: a valid DKIM signature and a sender of the admin map are required.
  const senderMap = from ? await loadSenderMap(deps.senderMap, user.userId) : [];
  const entry = senderMap.find((e) => e.senderAddress.toLowerCase() === from);
  const verdict = await deps.verifyDkim(mail.raw);
  const authentic =
    from !== null &&
    verdict.result === "pass" &&
    verdict.domain !== null &&
    sameSender(verdict) &&
    domainAligned(verdict.domain, from, entry?.dkimDomain);
  if (!authentic) {
    await emit("receipt.rejected", { receiptId, reason: "dkim_invalid", sender: from });
    return finish({
      ...base,
      state: "rejected",
      dkimResult: verdict.result,
      rejectReason: "dkim_invalid",
    });
  }
  if (!entry) {
    // Outside the admin map: announced only, neither the mail nor a receipt is stored.
    await emit("receipt.rejected", { receiptId, reason: "sender_unknown", sender: from });
    return { state: "rejected", receiptId, reason: "sender_unknown" };
  }
  const authed = { ...base, dkimResult: "pass" as const };

  // 2. Deduplicate by Message-ID. A redelivery also publishes what the first one still owes.
  const seen = messageId ? await deps.store.findByMessageId(user.userId, messageId) : null;
  if (seen) {
    await publishOwed(deps, seen);
    return finish({ ...authed, state: "duplicate" });
  }

  // 3. Fingerprint the template; an unknown layout is not parsed.
  const fingerprint = fingerprintTemplate({ sender: from, subject, body });
  const staticTemplate = deps.templates.find(
    (t) => t.senderKey === entry.senderKey && t.fingerprint === fingerprint,
  );
  const learned =
    !staticTemplate && deps.learning
      ? await deps.learning.templates.find(user.userId, entry.senderKey, fingerprint)
      : null;
  const template =
    staticTemplate ??
    (learned ? parserFromData(learned.id, learned.version, learned.parserData) : undefined);
  // Read before the first write: when identity cannot answer, the delivery is tried again.
  const rules = learned ? await learningSettings(deps, user.userId) : null;

  // A model read will follow and may show the transaction of a waiting test check, or one
  // that was already read as the test.
  const mayBeTest =
    deps.learning && (!template || learned)
      ? (await mayBeTestReceipt(deps, {
          userId: user.userId,
          senderKey: entry.senderKey,
          receivedAt: now,
        })) || (await deps.store.listTestReadRefs(user.userId)).some((r) => refAppears(r, body))
      : false;

  // Archived before anything is decided or announced, so no booked receipt lacks its mail.
  await deps.store.saveRawMail({
    receiptId,
    userId: user.userId,
    messageId,
    sender: from,
    receivedAt: base.receivedAt,
    sizeBytes: base.sizeBytes,
    dkimResult: authed.dkimResult,
    subject,
    body,
  });

  /** Unknown layout, or a learned parser that failed: the mail waits and the LLM may read it. */
  const routeToReading = async (): Promise<InboundOutcome> => {
    // Held back for a possible test receipt: `budget` must not ask about it.
    if (!mayBeTest) {
      await emit("receipt.unknown", {
        receiptId,
        templateFingerprint: fingerprint,
        sender: entry.senderKey,
      });
    }
    const record = withSteps(
      {
        ...authed,
        state: "needs_confirmation" as const,
        fingerprint,
        senderKey: entry.senderKey,
        mail: { subject, body },
      },
      stepAt("authenticate", "pass", now),
      stepAt("deduplicate_message", "pass", now),
      stepAt("fingerprint", "unknown", now),
      ...(deps.learning
        ? [stepAt("read", mayBeTest ? READ_REQUESTED_UNANNOUNCED : "requested", now)]
        : []),
    );
    if (!deps.learning) return finish(record);
    // Saved with the request it owes before the request is published: an answer of `ai` may
    // arrive during the publish, and a failed publish stays owed for the outbox to retry.
    await saveAndPublish(
      deps,
      record,
      envelope("template.read_requested", { receiptId, templateFingerprint: fingerprint }),
    );
    return { state: record.state, receiptId, reason: record.rejectReason };
  };
  if (!template) return routeToReading();

  // 4. Parse and verify: evidence must appear verbatim in the email.
  const result = template.parse(body);
  const failure = !result.ok
    ? `parse_${result.reason}`
    : !verifyEvidence(result.raw, body)
      ? "not_verbatim"
      : null;
  if (!result.ok || failure) {
    if (learned && rules) {
      await recordFailure(deps, learned, rules, now);
      return routeToReading();
    }
    await emit("receipt.failed", { receiptId, reason: failure ?? "parse_error" });
    return finish({ ...authed, state: "failed", fingerprint, templateId: template.id });
  }

  // 5. Deduplicate by (userId, bankTransactionRef): booked, or already read as the test.
  const ref = result.fields.bankTransactionRef;
  return withRefLock(user.userId, ref, async (): Promise<InboundOutcome> => {
    const booked =
      (await deps.store.findTestReadByRef(user.userId, ref)) ??
      (await deps.store.findParsedByRef(user.userId, ref));
    if (booked) {
      await publishOwed(deps, booked);
      return finish({ ...authed, state: "duplicate", fingerprint, bankTransactionRef: ref });
    }

    if (learned && rules) await recordMatch(deps, learned, rules, now);

    // Test-transaction check: a receipt of the account under test is read, not booked.
    const unbooked: ReceiptRecord = {
      ...authed,
      state: "needs_confirmation",
      fingerprint,
      templateId: template.id,
      templateVersion: template.version,
    };
    if (
      !result.foreign &&
      (await answerTestCheck(
        deps,
        envelope,
        {
          userId: user.userId,
          senderKey: entry.senderKey,
          accountTail: result.fields.bankAccountHint,
          memo: result.fields.memo,
          receivedAt: now,
          readAt: now,
        },
        { record: { ...unbooked, bankTransactionRef: ref, fields: result.fields }, undo: unbooked },
      ))
    ) {
      return { state: "needs_confirmation", receiptId };
    }

    // 6. Foreign card: an authorization is held, never booked; the debit carries the final VND.
    const foreign = result.foreign;
    const windowHours = user.holdMatchWindowHours ?? deps.settings.holdMatchWindowHours;
    const common = { ...authed, fingerprint, templateId: template.id, bankTransactionRef: ref };
    let held: ReceiptRecord | null = null;
    if (foreign) {
      const at = result.fields.occurredAt;
      const heldAuth = await deps.store.findHeldByPairKey(user.userId, foreign.pairKey);
      const parsedPeer = await deps.store.findParsedByPairKey(user.userId, foreign.pairKey);
      const inWindow = (r: ReceiptRecord | null) =>
        r?.fields !== undefined && withinWindow(r.fields.occurredAt, at, windowHours);
      if (foreign.stage === "authorization") {
        // Already held, or its debit was booked first: counting it again would double the expense.
        if (inWindow(heldAuth) || inWindow(parsedPeer)) {
          return finish({ ...common, state: "duplicate", pairKey: foreign.pairKey });
        }
        return finish({
          ...common,
          state: "parsing",
          templateVersion: template.version,
          fields: result.fields,
          pairKey: foreign.pairKey,
        });
      }
      // The purchase is already booked from an earlier debit: never count it twice.
      if (inWindow(parsedPeer)) {
        return finish({ ...common, state: "duplicate", pairKey: foreign.pairKey });
      }
      held = inWindow(heldAuth) ? heldAuth : null;
    }

    // Consume the authorization first: if we crash before the debit is saved, a redelivered
    // debit stands alone and is still booked once, and the authorization can never re-pair.
    if (held) assertTransition(held.state, "duplicate");
    if (held) await deps.store.save({ ...held, state: "duplicate", pairedReceiptId: receiptId });

    const parsedRecord: ReceiptRecord = {
      ...common,
      state: "parsed",
      templateVersion: template.version,
      fields: result.fields,
      ...(foreign ? { pairKey: foreign.pairKey } : {}),
    };
    await saveAndPublish(
      deps,
      parsedRecord,
      envelope("receipt.parsed", {
        receiptId,
        ...result.fields,
        ...(foreign
          ? {
              currency: foreign.currency,
              foreignAmountMinor: foreign.foreignAmountMinor,
              merchant: foreign.merchant,
            }
          : {}),
        source: "parser",
        templateId: template.id,
        templateVersion: template.version,
        fxProvisional: false,
      }),
    );
    return { state: "parsed", receiptId };
  });
}
