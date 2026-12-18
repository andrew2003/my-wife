/** HTTP routes of the bank accounts (ADR 0076). The request body is never logged or echoed. */
import {
  CreateBankAccountRequestSchema,
  UpdateBankAccountRequestSchema,
  type BankAccount,
  type BankAccountView,
} from "@my-wife/contracts";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AccountChangeError, AccountChangeResult } from "./account-changes";
import { toPublicAccount } from "./bank-accounts";
import type { SampleBudgetRecord, SampleBudgetStore } from "./onboarding";
import { issueFundingCode } from "./transfer-codes";

export interface AccountRouteDeps {
  store: SampleBudgetStore;
  now: () => Date;
  newId: () => string;
}

const STATUS: Record<AccountChangeError, number> = {
  cycle_not_found: 404,
  account_not_found: 404,
  account_invalid: 400,
  account_code_invalid: 400,
  account_code_reserved: 400,
  account_code_taken: 409,
  account_locked: 409,
  account_holds_categories: 409,
  account_in_use: 409,
};

const refuse = (reply: FastifyReply, error: AccountChangeError, field?: string) =>
  reply.code(STATUS[error]).send({
    ok: false,
    error: { code: `budget.${error}`, ...(field ? { details: { field } } : {}) },
  });

/**
 * Pure: the account as the routes answer it, with the funding code of the draft cycle (the current
 * one, or else the drafted next one). Without a draft cycle no code can be issued.
 */
function toAccountView(
  account: BankAccount,
  record: SampleBudgetRecord | undefined,
): BankAccountView {
  const cycle = record?.cycle.state === "draft" ? record.cycle : record?.nextDraft?.cycle;
  const view = toPublicAccount(account);
  if (!cycle) return view;
  return {
    ...view,
    fundingCode: issueFundingCode({ cycleSequence: cycle.sequence, accountCode: account.code }),
  };
}

export function registerAccountRoutes(app: FastifyInstance, deps: AccountRouteDeps): void {
  const userOf = (req: FastifyRequest): string | undefined => {
    const userId = req.headers["x-user-id"];
    return typeof userId === "string" && userId !== "" ? userId : undefined;
  };
  const unauthorized = (reply: FastifyReply) =>
    reply.code(401).send({ ok: false, error: { code: "unauthorized" } });
  const answer = async (
    reply: FastifyReply,
    userId: string,
    result: AccountChangeResult,
    status = 200,
  ) => {
    if (!result.ok) return refuse(reply, result.error, result.field);
    const account = toAccountView(result.account, await deps.store.find(userId));
    return reply.code(status).send({ ok: true, data: { account } });
  };
  // The message of a body parse error quotes the body, so it is neither logged nor returned.
  const errorHandler = (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    if (err.statusCode && err.statusCode < 500) return refuse(reply, "account_invalid");
    req.log.error({ errorName: err.name }, "bank account request failed");
    return reply.code(500).send({ ok: false, error: { code: "internal_error" } });
  };

  app.get("/budget/accounts", async (req, reply) => {
    const userId = userOf(req);
    if (!userId) return unauthorized(reply);
    const record = await deps.store.find(userId);
    const accounts = (record?.accounts ?? []).map((a) => toAccountView(a, record));
    return { ok: true, data: { accounts } };
  });

  app.post("/budget/accounts", { errorHandler }, async (req, reply) => {
    const userId = userOf(req);
    if (!userId) return unauthorized(reply);
    const body = CreateBankAccountRequestSchema.safeParse(req.body);
    if (!body.success) {
      return refuse(reply, "account_invalid", body.error.issues[0]?.path[0]?.toString());
    }
    const input = { ...body.data, id: deps.newId() };
    return answer(reply, userId, await deps.store.addAccount(userId, input, deps.now()), 201);
  });

  app.put("/budget/accounts/:id", { errorHandler }, async (req, reply) => {
    const userId = userOf(req);
    if (!userId) return unauthorized(reply);
    const body = UpdateBankAccountRequestSchema.safeParse(req.body);
    if (!body.success) {
      return refuse(reply, "account_invalid", body.error.issues[0]?.path[0]?.toString());
    }
    const { id } = req.params as { id: string };
    const result = await deps.store.updateAccount(userId, id, body.data, deps.now());
    return answer(reply, userId, result);
  });

  app.delete("/budget/accounts/:id", async (req, reply) => {
    const userId = userOf(req);
    if (!userId) return unauthorized(reply);
    const { id } = req.params as { id: string };
    const result = await deps.store.deleteAccount(userId, id, deps.now());
    if (!result.ok) return refuse(reply, result.error, result.field);
    return { ok: true, data: { accountId: id } };
  });
}
