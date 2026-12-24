import {
  answerErrorKey,
  canSendAnswer,
  submitAnswer,
  validFiles,
  type AnswerDraft,
} from "./budget-penalties";
import { grantConsentOutcome, loadConsents } from "./privacy";
import { isAgreed } from "./settings-privacy";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const CONSENT_REQUIRED = answerErrorKey("rules.evidence_consent_required");

/** The open consent panel of one fault; `errorKey` is a failed grant. */
export interface ConsentAsk {
  faultId: string;
  errorKey: string | null;
}

export interface AnswerSendState {
  busyId: string | null;
  ask: ConsentAsk | null;
}

export interface AnswerSenderOptions {
  doFetch?: FetchLike;
  onState: (state: AnswerSendState) => void;
  /** null clears the error of the fault. */
  onError: (faultId: string, errorKey: string | null) => void;
  onSent: (faultId: string) => Promise<void>;
}

/**
 * Sends one fault answer at a time. Evidence files are not posted before the `evidence` consent
 * is in force: without it the sender asks first and posts after the grant.
 */
export function createAnswerSender({ doFetch, onState, onError, onSent }: AnswerSenderOptions) {
  let busyId: string | null = null;
  let ask: ConsentAsk | null = null;
  let asked: AnswerDraft | null = null;
  /** Raised by `dismiss`; a request started before it must not send or ask any more. */
  let revision = 0;

  const publish = () => onState({ busyId, ask });
  const close = () => {
    ask = null;
    asked = null;
  };
  const open = (faultId: string, draft: AnswerDraft) => {
    ask = { faultId, errorKey: null };
    asked = draft;
  };

  /** Runs one step while every other press is ignored. */
  const lock = async (faultId: string, step: () => Promise<void>) => {
    if (busyId !== null) return;
    busyId = faultId;
    publish();
    try {
      await step();
    } finally {
      busyId = null;
      publish();
    }
  };

  const post = async (faultId: string, draft: AnswerDraft, started: number) => {
    const res = await submitAnswer(faultId, draft, doFetch);
    if (res.ok) {
      close();
      await onSent(faultId);
      return;
    }
    const needsConsent = res.errorKey === CONSENT_REQUIRED && validFiles(draft).length > 0;
    if (needsConsent && started === revision) open(faultId, draft);
    else {
      close();
      onError(faultId, res.errorKey);
    }
  };

  return {
    send: async (faultId: string, draft: AnswerDraft) => {
      if (!canSendAnswer(draft)) return;
      await lock(faultId, async () => {
        const started = revision;
        close();
        onError(faultId, null);
        if (validFiles(draft).length > 0) {
          const read = await loadConsents(doFetch);
          if (started !== revision) return;
          if (read.status === "error") return onError(faultId, answerErrorKey(""));
          if (!isAgreed(read.consents, "evidence")) return open(faultId, draft);
        }
        await post(faultId, draft, started);
      });
    },

    allowAndSend: async () => {
      if (!ask || !asked) return;
      const { faultId } = ask;
      const draft = asked;
      await lock(faultId, async () => {
        const started = revision;
        ask = { faultId, errorKey: null };
        publish();
        const outcome = await grantConsentOutcome("evidence", doFetch);
        if (started !== revision) return;
        if (outcome !== "granted") {
          const suffix = outcome === "outdated" ? "outdated" : "error";
          ask = { faultId, errorKey: `budget.penalties.consent.${suffix}` };
          return;
        }
        await post(faultId, draft, started);
      });
    },

    /** "Not now", a changed draft or a closed form. */
    dismiss: () => {
      revision += 1;
      close();
      publish();
    },
  };
}
