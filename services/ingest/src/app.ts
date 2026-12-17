import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "@my-wife/config";
import {
  ConfirmTemplateRequestSchema,
  InboundEmailWebhookRequestSchema,
  SaveBankMailSettingRequestSchema,
} from "@my-wife/contracts";
import { createServiceApp, type ServiceDeps } from "@my-wife/service-kit";
import {
  expireTests,
  saveBankMailSetting,
  startTest,
  UnknownSenderError,
  type BankMailSetting,
  type BankMailStore,
} from "./bank-mail";
import { BudgetUnavailableError, type BankAccountSource } from "./budget-client";
import {
  forwardingAddress,
  newAddressToken,
  type ForwardingAddressStore,
} from "./forwarding-address";
import { IdentityUnavailableError } from "./identity-client";
import { confirmTemplateRead, rejectTemplateRead } from "./learning";
import { loadSenderMap, processInbound, type PipelineDeps } from "./pipeline";
import { USER_REJECTED } from "./store";

export const SERVICE_NAME = "ingest";
export const SECRET_HEADER = "x-ingest-secret";
export const WEBHOOK_PATH = "/webhook/inbound-email";

export const USER_HEADER = "x-user-id";
export const RAW_EMAIL_PATH = "/receipts/:receiptId/raw-email";
export const CONFIRM_TEMPLATE_PATH = "/receipts/:receiptId/confirm-template";
export const FORWARDING_PENDING_PATH = "/forwarding/pending";
export const FORWARDING_ADDRESS_PATH = "/forwarding/address";

export type IngestDeps = Omit<PipelineDeps, "newId"> & {
  /** Where each user's forwarding address is kept; with it `GET /forwarding/address` exists. */
  addresses?: ForwardingAddressStore;
  /** `in.<domain>` of the forwarding addresses; null while the deployment has no domain. */
  mailDomain?: string | null;
  /** The user's bank accounts; with it and `bankMail` the bank-mail routes exist. */
  accounts?: BankAccountSource;
  /** Shared secret expected in the `x-ingest-secret` header, never logged; empty refuses all. */
  secret: string;
  newId?: () => string;
  /** False while no mail can be stored (no master key); the webhook then answers 503. */
  canStoreMail?: boolean;
  /** Time source so the service can be simulated. */
  now: () => Date;
};

const digest = (s: string) => createHash("sha256").update(s).digest();

function secretMatches(given: unknown, expected: string): boolean {
  if (!expected || typeof given !== "string" || given.length === 0) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

// Only mail that passed the DKIM check can answer a test, so a read check is a verified one.
const view = ({ userId: _userId, ...setting }: BankMailSetting) => ({
  ...setting,
  ...(setting.testState === "read" ? { dkimVerified: true as const } : {}),
});

/** The gateway sets `x-user-id` after verifying the session. */
function registerBankMailRoutes(
  app: ReturnType<typeof createServiceApp>,
  ingest: IngestDeps,
  bankMail: BankMailStore,
  accounts: BankAccountSource,
) {
  const userOf = (req: FastifyRequest) => {
    const userId = req.headers[USER_HEADER];
    return typeof userId === "string" && userId.length > 0 ? userId : null;
  };
  const refuse = (reply: FastifyReply, status: number, code: string, field?: string) =>
    reply
      .code(status)
      .send({ ok: false, error: { code, ...(field ? { details: { field } } : {}) } });
  const timeout = async (userId: string) =>
    (await ingest.testReadTimeout?.(userId)) ?? ingest.settings.testReadTimeoutMinutes;
  /** An id that is not among the user's own accounts is not found, whoever else has it. */
  const ownAccount = async (userId: string, accountId: string) =>
    (await accounts.list(userId)).find((a) => a.id === accountId);
  const errorHandler = (err: Error, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof BudgetUnavailableError)
      return refuse(reply, 503, "ingest.budget_unavailable");
    if (err instanceof IdentityUnavailableError)
      return refuse(reply, 503, "ingest.identity_unavailable");
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return refuse(reply, status, "invalid_request");
    req.log.error({ errorName: err.name }, "bank-mail request failed");
    return refuse(reply, 500, "internal_error");
  };

  app.get("/bank-mail-settings", { errorHandler }, async (req, reply) => {
    const userId = userOf(req);
    if (!userId) return refuse(reply, 401, "unauthorized");
    await expireTests(bankMail, userId, ingest.now(), await timeout(userId));
    return { ok: true, data: { settings: (await bankMail.listByUser(userId)).map(view) } };
  });

  app.put<{ Params: { accountId: string } }>(
    "/bank-mail-settings/:accountId",
    { errorHandler },
    async (req, reply) => {
      const userId = userOf(req);
      if (!userId) return refuse(reply, 401, "unauthorized");
      const body = SaveBankMailSettingRequestSchema.safeParse(req.body);
      if (!body.success) return refuse(reply, 400, "invalid_request");
      const account = await ownAccount(userId, req.params.accountId);
      if (!account) return refuse(reply, 404, "not_found");
      try {
        const saved = await saveBankMailSetting(
          bankMail,
          await loadSenderMap(ingest.senderMap, userId),
          { userId, account, ...body.data },
        );
        return { ok: true, data: view(saved) };
      } catch (err) {
        if (!(err instanceof UnknownSenderError)) throw err;
        return refuse(reply, 422, "unknown_sender", "senderAddress");
      }
    },
  );

  app.post<{ Params: { accountId: string } }>(
    "/bank-mail-settings/:accountId/test",
    { errorHandler },
    async (req, reply) => {
      const userId = userOf(req);
      if (!userId) return refuse(reply, 401, "unauthorized");
      const account = await ownAccount(userId, req.params.accountId);
      const started = account && (await startTest(bankMail, userId, account, ingest.now()));
      if (!started) return refuse(reply, 404, "not_found");
      return { ok: true, data: view(started) };
    },
  );
}

/** Factory used by main.ts, the dev runner and tests; no process-level globals (ADR 0007). */
export function createApp(config: AppConfig, deps: ServiceDeps & { ingest?: IngestDeps } = {}) {
  const app = createServiceApp({
    name: SERVICE_NAME,
    logLevel: config.logLevel,
    nats: deps.nats,
  });

  const ingest = deps.ingest;
  if (ingest) {
    // base64 inflates by 4/3; the exact size is checked again on the decoded message.
    const bodyLimit = Math.ceil((ingest.settings.maxEmailBytes * 4) / 3) + 4096;
    // Checked on the headers alone, so the body of an unknown caller is never read or parsed.
    const onRequest = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!secretMatches(req.headers[SECRET_HEADER], ingest.secret)) {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      // A temporary failure, so the mail worker delivers again once the key is set.
      if (ingest.canStoreMail === false) {
        return reply
          .code(503)
          .send({ ok: false, error: { code: "ingest.mail_storage_unavailable" } });
      }
    };
    app.post(WEBHOOK_PATH, { bodyLimit, onRequest }, async (req, reply) => {
      const body = InboundEmailWebhookRequestSchema.safeParse(req.body);
      if (!body.success) {
        return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
      }
      let outcome;
      try {
        outcome = await processInbound(
          {
            toAddress: body.data.toAddress,
            raw: Buffer.from(body.data.rawBase64, "base64"),
            // Only an optimisation: the decoded size is still checked in the pipeline.
            declaredSizeBytes: body.data.sizeBytes,
          },
          { ...ingest, newId: ingest.newId ?? randomUUID },
          ingest.now(),
        );
      } catch (err) {
        if (!(err instanceof IdentityUnavailableError)) throw err;
        req.log.error({ reason: err.message }, "inbound mail not processed");
        // A temporary failure: nothing was stored and the mail can be delivered again.
        return reply.code(503).send({ ok: false, error: { code: "ingest.identity_unavailable" } });
      }
      if (outcome.state === "unknown_address") {
        return reply.code(404).send({ ok: false, error: { code: "unknown_address" } });
      }
      if (outcome.state === "rejected") {
        return reply.code(422).send({ ok: false, error: { code: outcome.reason ?? "rejected" } });
      }
      return { ok: true, data: { receiptId: outcome.receiptId, state: outcome.state } };
    });
  }

  const forwarding = ingest?.forwarding;
  if (ingest && forwarding) {
    // The gateway sets `x-user-id` after verifying the session; the user sees only their own.
    app.get(FORWARDING_PENDING_PATH, async (req, reply) => {
      const userId = req.headers[USER_HEADER];
      if (typeof userId !== "string" || userId.length === 0) {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      const pending = await forwarding.findPending(userId, ingest.now());
      return {
        ok: true,
        data: {
          pendingConfirmationCode: pending?.code ?? null,
          confirmationLink: pending?.link ?? null,
          confirmationExpiresAt: pending?.expiresAt ?? null,
        },
      };
    });
  }

  const addresses = ingest?.addresses;
  if (ingest && addresses) {
    app.get(FORWARDING_ADDRESS_PATH, async (req, reply) => {
      const userId = req.headers[USER_HEADER];
      if (typeof userId !== "string" || userId.length === 0) {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      if (!ingest.mailDomain) {
        return reply
          .code(503)
          .send({ ok: false, error: { code: "ingest.forwarding_unavailable" } });
      }
      const now = ingest.now();
      const token = await addresses.claimToken(userId, newAddressToken(), now);
      const pending = await ingest.forwarding?.findPending(userId, now);
      return {
        ok: true,
        data: {
          address: forwardingAddress(token, ingest.mailDomain),
          pendingConfirmationCode: pending?.code ?? null,
          confirmationExpiresAt: pending?.expiresAt ?? null,
        },
      };
    });
  }

  if (ingest?.bankMail && ingest.accounts) {
    registerBankMailRoutes(app, ingest, ingest.bankMail, ingest.accounts);
  }

  if (ingest) {
    // The receipt screen reads one receipt with its normalized fields (the user's own only).
    app.get<{ Params: { receiptId: string } }>("/receipts/:receiptId", async (req, reply) => {
      const userId = req.headers[USER_HEADER];
      if (typeof userId !== "string" || userId.length === 0) {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      const record = await ingest.store.findById(req.params.receiptId);
      // Told apart from a receipt without facts, so a reader knows there will never be any.
      if (record?.userId === userId && record.rejectReason === USER_REJECTED) {
        return reply.code(404).send({ ok: false, error: { code: "ingest.receipt_rejected" } });
      }
      const fields = record?.fields ?? record?.llmRead?.fields;
      if (!record || record.userId !== userId || !fields) {
        return reply.code(404).send({ ok: false, error: { code: "not_found" } });
      }
      return {
        ok: true,
        data: {
          state: record.state,
          receipt: {
            receiptId: record.id,
            ...fields,
            source: record.source ?? "parser",
            ...(record.templateId ? { templateId: record.templateId } : {}),
            ...(record.templateVersion ? { templateVersion: record.templateVersion } : {}),
            fxProvisional: false,
          },
        },
      };
    });
  }

  if (ingest) {
    // Read by the ai service for an unknown layout. A receipt of another user looks like a
    // missing one, so ids cannot be probed.
    app.get<{ Params: { receiptId: string } }>(RAW_EMAIL_PATH, async (req, reply) => {
      const userId = req.headers[USER_HEADER];
      if (typeof userId !== "string" || userId.length === 0) {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      const record = await ingest.store.findById(req.params.receiptId);
      if (!record || record.userId !== userId || !record.mail) {
        return reply.code(404).send({ ok: false, error: { code: "not_found" } });
      }
      return {
        ok: true,
        data: { sender: record.sender, subject: record.mail.subject, body: record.mail.body },
      };
    });
  }

  if (ingest?.learning) {
    // The user decides on the first model read of a new layout: only an accepted one is booked.
    app.post<{ Params: { receiptId: string } }>(CONFIRM_TEMPLATE_PATH, async (req, reply) => {
      const userId = req.headers[USER_HEADER];
      if (typeof userId !== "string" || userId.length === 0) {
        return reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
      }
      // Only an explicit decision about this receipt counts.
      const body = ConfirmTemplateRequestSchema.safeParse(req.body);
      if (!body.success || body.data.receiptId !== req.params.receiptId) {
        return reply.code(400).send({ ok: false, error: { code: "invalid_request" } });
      }
      const { accept } = body.data;
      const decide = accept ? confirmTemplateRead : rejectTemplateRead;
      const result = await decide(
        { ...ingest, newId: ingest.newId ?? randomUUID },
        userId,
        req.params.receiptId,
        ingest.now(),
      );
      if (result.ok) return { ok: true, data: { state: accept ? "parsed" : "rejected" } };
      const status = result.code === "not_found" ? 404 : 409;
      return reply.code(status).send({ ok: false, error: { code: result.code } });
    });
  }
  return app;
}
