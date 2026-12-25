/**
 * Collects the action items (spec 31 section 4) that no owner pushes to `PUT /action-items`:
 * those of `rules`, `budget`, `ai` and `ingest` are read from their routes, and
 * `question_open` comes from the questions notify keeps itself. Every read is the complete current
 * set of one owner, so running it again changes nothing and a resolved fact simply drops out. The
 * item of a failing chat bot is kept by the deliveries (`chat-health`), not here.
 */
import {
  ListFaultsResponseSchema,
  ListPenaltiesResponseSchema,
  SETTINGS,
  type ActionItem,
  type ActionItemReport,
  type EventEnvelope,
  type EventPayload,
  type ServiceName,
} from "@my-wife/contracts";
import type { QuestionStore, StoredQuestion } from "../questions/question-service";
import type { ActionItemService } from "./action-item-service";
import { readBudgetItems } from "./budget-items";
import { readBankMailItems, readLlmKeyItems } from "./channel-items";
import { errorDetails } from "./error-details";

/** A read the To do screen waits for; a technical limit, not a user rule. */
const READ_TIMEOUT_MS = 3_000;

export interface ActionItemSources {
  /** Read per request, so a service that starts later can be named. */
  rulesUrl: () => string;
  budgetUrl: () => string;
  /** The items of an owner without a URL are not collected. */
  aiUrl?: () => string;
  ingestUrl?: () => string;
  fetch?: typeof fetch;
  /** How long `GET /action-items` waits before it answers with the stored list. */
  deadlineMs?: number;
}

export interface ActionItemCollectorDeps extends ActionItemSources {
  actionItems: ActionItemService;
  questions: QuestionStore;
  now: () => Date;
  /** `calendar.time_zone` of the user; the registry default when absent. */
  timeZoneOf: (userId: string) => Promise<string | undefined>;
  log: { warn: (details: object, message: string) => void };
}

/** The late-night reasons of `schedule` may be left unanswered: nothing to do about them (#1484). */
const isOptional = ({ question, subjectRef }: StoredQuestion) =>
  question.sourceService === "schedule" && subjectRef === "routine:sleep:late_night";

/**
 * Waits for a collection at most `ms`; it goes on in the background and what is stored is used
 * meanwhile.
 */
export async function withDeadline(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The longest a reader or a digest waits for a collection; a technical limit. */
export const COLLECTION_DEADLINE_MS = 3_000;

/** The active accounts, from identity's internal route. */
export async function readActiveUserIds(
  identityUrl: string,
  send: typeof fetch = fetch,
): Promise<string[]> {
  const res = await send(`${identityUrl}/internal/users`, {
    headers: { "x-internal-service": "notify" },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`identity answered ${res.status}`);
  return ((await res.json()) as { data: { userIds: string[] } }).data.userIds;
}

export function createActionItemCollector(deps: ActionItemCollectorDeps) {
  const send = deps.fetch ?? fetch;

  const get = (base: string, userId: string, path: string) =>
    send(`${base}${path}`, {
      headers: { "x-user-id": userId },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });

  const read = async (userId: string, path: string): Promise<unknown> => {
    const res = await get(deps.rulesUrl(), userId, path);
    if (!res.ok) throw new Error(`rules answered ${res.status}`);
    return res.json();
  };

  const readFrom = async (owner: ServiceName, base: string, userId: string, path: string) => {
    const res = await get(base, userId, path);
    if (!res.ok) throw new Error(`${owner} answered ${res.status}`);
    return res.json() as Promise<unknown>;
  };

  const timeZone = async (userId: string) =>
    (await deps.timeZoneOf(userId)) ?? SETTINGS["calendar.time_zone"].default;

  const dayFormat = async (userId: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: await timeZone(userId) });

  const penaltyItem = (
    p: { id: string; amountVnd: number; dueDate: string | null },
    day: Intl.DateTimeFormat,
  ): ActionItemReport => ({
    kind: "penalty_due",
    ownerService: "rules",
    ref: p.id,
    title: p.dueDate
      ? {
          key: "rules.action.penalty_due",
          params: { amountVnd: p.amountVnd, dueDate: day.format(new Date(p.dueDate)) },
        }
      : { key: "rules.action.penalty_due_undated", params: { amountVnd: p.amountVnd } },
    dueAt: p.dueDate,
    link: "/penalties",
  });

  /** The entries rules asks payment for now: a retracted one is not listed, a paid one not `due`. */
  async function duePenalties(userId: string) {
    const body = ListPenaltiesResponseSchema.parse(await read(userId, "/penalties"));
    if (!body.ok) throw new Error(body.error.code);
    return body.data.penalties.filter((p) => p.status === "due");
  }

  async function penaltyItems(userId: string): Promise<ActionItemReport[]> {
    const due = await duePenalties(userId);
    if (due.length === 0) return [];
    const day = await dayFormat(userId);
    return due.map((p) => penaltyItem(p, day));
  }

  /**
   * What an issued penalty asks for now, or undefined when nothing. The event may be late or
   * delivered again, so the ledger decides. While it cannot be read, an open item stays as it is,
   * a resolved one stays resolved and only an unknown penalty is taken from the event.
   */
  async function issuedItem(
    userId: string,
    issued: EventPayload<"penalty.issued">,
    open: ActionItem | undefined,
  ): Promise<ActionItemReport | undefined> {
    const { penaltyId, amountVnd, dueDate } = issued;
    let due: Awaited<ReturnType<typeof duePenalties>>;
    try {
      due = await duePenalties(userId);
    } catch (err) {
      if (open) return open;
      const ref = { ownerService: "rules", kind: "penalty_due", ref: penaltyId } as const;
      // Delivered again, when the ledger can tell whether it is owed once more.
      if (await deps.actionItems.isResolved(userId, ref)) throw err;
      return penaltyItem({ id: penaltyId, amountVnd, dueDate }, await dayFormat(userId));
    }
    const entry = due.find((p) => p.id === penaltyId);
    return entry && penaltyItem(entry, await dayFormat(userId));
  }

  /**
   * The ledger entry does not say since when it is due; the `penalty.issued` event does. It
   * is stored as the item's opened time, and collections keep it. The earliest time wins: the same
   * payment may be asked for again, and a collection may have listed the penalty before its event.
   * Throws when the item cannot be stored, so the event is delivered again.
   */
  async function penaltyIssued(event: EventEnvelope): Promise<void> {
    const { userId } = event;
    if (event.type !== "penalty.issued" || !userId) return;
    const issued = event.payload as EventPayload<"penalty.issued">;
    const { penaltyId } = issued;
    let failure: { err: unknown } | undefined;
    await serialized(userId, async () => {
      try {
        const open = (await deps.actionItems.list(userId)).find(
          (i) => i.kind === "penalty_due" && i.ref === penaltyId,
        );
        const item = await issuedItem(userId, issued, open);
        if (!item) return;
        const openedAt =
          open && Date.parse(open.openedAt) < Date.parse(event.occurredAt)
            ? open.openedAt
            : event.occurredAt;
        await deps.actionItems.sync(
          userId,
          "rules",
          [{ ...item, openedAt }],
          (other) => other.kind === "penalty_due" && other.ref === penaltyId,
        );
      } catch (err) {
        // Kept out of the queue, which later jobs of the user wait on.
        failure = { err };
      }
    });
    if (failure) throw failure.err;
  }

  async function faultItems(userId: string): Promise<ActionItemReport[]> {
    const items: ActionItemReport[] = [];
    let cursor: string | null | undefined;
    do {
      const after = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const body = ListFaultsResponseSchema.parse(
        await read(userId, `/faults?status=pending_reason${after}`),
      );
      if (!body.ok) throw new Error(body.error.code);
      for (const fault of body.data.faults) {
        items.push({
          kind: "fault_pending_reason",
          ownerService: "rules",
          ref: fault.id,
          title: { key: "rules.action.fault_pending_reason", params: {} },
          openedAt: fault.occurredAt,
          dueAt: fault.faultDeadline,
          link: "/faults",
        });
      }
      cursor = body.data.nextCursor;
    } while (cursor);
    return items;
  }

  async function openQuestions(userId: string): Promise<StoredQuestion[]> {
    const now = deps.now().getTime();
    const open = await deps.questions.listByState(["delivered", "delivered_inbox_only"]);
    return open.filter(
      (q) => q.userId === userId && Date.parse(q.question.expiresAt) > now && !isOptional(q),
    );
  }

  async function collectQuestions(userId: string): Promise<void> {
    const open = await openQuestions(userId);
    await deps.actionItems.sync(
      userId,
      "notify",
      open.map(({ question }) => ({
        kind: "question_open",
        ownerService: "notify",
        ref: question.id,
        title: { key: "notify.action.question_open", params: {} },
        dueAt: question.expiresAt,
        link: "/inbox",
      })),
      // The owner set also holds the failing chat bot, which the deliveries keep.
      (item) => item.kind === "question_open",
    );
    await markAsked(userId, open);
  }

  /**
   * A question that reached the chat is a message about its item, so no digest repeats it: about
   * the question itself, and about the payment budget asks the category of.
   */
  async function markAsked(userId: string, open: StoredQuestion[]): Promise<void> {
    const delivered = open.filter((q) => q.question.state === "delivered");
    if (delivered.length === 0) return;
    const questions = new Set(delivered.map((q) => q.question.id));
    // `anomaly:<id>` and `transaction:<id>` carry the ref of the budget item.
    const payments = new Set(
      delivered.flatMap(
        (q) => /^(?:anomaly|transaction):(.+)$/.exec(q.subjectRef ?? "")?.[1] ?? [],
      ),
    );
    for (const item of (await deps.actionItems.view(userId)).items) {
      if (item.messagedAt) continue;
      const asked =
        (item.kind === "question_open" && questions.has(item.ref)) ||
        (item.kind === "transaction_unassigned" && payments.has(item.ref));
      if (asked) await deps.actionItems.markMessaged(userId, item);
    }
  }

  async function collectBudget(userId: string): Promise<void> {
    const items = await readBudgetItems(
      (path) => get(deps.budgetUrl(), userId, path),
      () => timeZone(userId),
    );
    await deps.actionItems.sync(userId, "budget", items);
    await markAsked(userId, await openQuestions(userId));
  }

  async function collectRules(userId: string): Promise<void> {
    // Both kinds belong to one owner set, so a failed read of either keeps what is listed.
    const items = [...(await penaltyItems(userId)), ...(await faultItems(userId))];
    await deps.actionItems.sync(userId, "rules", items);
  }

  /** The owners read over an optional URL. */
  const optional = [
    {
      owner: "ai" as const,
      url: deps.aiUrl,
      read: (userId: string, base: string) =>
        readLlmKeyItems((path) => readFrom("ai", base, userId, path)),
    },
    {
      owner: "ingest" as const,
      url: deps.ingestUrl,
      read: (userId: string, base: string) =>
        readBankMailItems((path) => readFrom("ingest", base, userId, path)),
    },
  ];
  const collectOptional = (userId: string) =>
    optional.map(({ owner, url, read }) =>
      url
        ? attempt(userId, owner, async () => {
            await deps.actionItems.sync(userId, owner, await read(userId, url()));
          })
        : undefined,
    );

  /** One after the other per user, so an older read never overwrites a newer one. */
  const queues = new Map<string, Promise<void>>();
  const serialized = (userId: string, job: () => Promise<void>) => {
    const next = (queues.get(userId) ?? Promise.resolve()).then(job);
    queues.set(userId, next);
    return next;
  };
  const attempt = async (userId: string, owner: ServiceName, job: () => Promise<void>) => {
    try {
      await job();
    } catch (err) {
      deps.log.warn({ userId, owner, ...errorDetails(err) }, "action items not collected");
    }
  };

  /** A refresh asked for but not started yet; later callers share it instead of queueing more. */
  const waiting = new Map<string, Promise<void>>();
  const refresh = (userId: string) => {
    let next = waiting.get(userId);
    if (!next) {
      next = serialized(userId, async () => {
        waiting.delete(userId);
        await attempt(userId, "notify", () => collectQuestions(userId));
        // Side by side, so that one slow service does not use up the time of the others.
        await Promise.all([
          attempt(userId, "rules", () => collectRules(userId)),
          attempt(userId, "budget", () => collectBudget(userId)),
          ...collectOptional(userId),
        ]);
      });
      waiting.set(userId, next);
    }
    return next;
  };

  return {
    penaltyIssued,
    /** Brings every collected kind of the user up to date; never throws. */
    refresh,
    /** Only the questions, for the moment one reaches the chat; never throws. */
    refreshQuestions: (userId: string) =>
      serialized(userId, () => attempt(userId, "notify", () => collectQuestions(userId))),
  };
}
