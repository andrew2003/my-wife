import type { Locale } from "@my-wife/contracts";
import { renderMessage } from "../i18n";
import { wrapUntrusted } from "../chat/untrusted";
import type { LlmProvider } from "../llm";
import type { FaultSummary } from "../clients";
import type { EvidenceFacts } from "./read-model";

/** Read-only view of the user's faults (the rules service). */
export interface FaultSource {
  get(userId: string, faultId: string): Promise<FaultSummary | null>;
}

export class DraftError extends Error {
  constructor(readonly code: "not_found" | "fault_final") {
    super(code);
  }
}

export interface FaultAnswerDraft {
  faultId: string;
  /** Reason text for the user to edit; nothing has been sent or saved. */
  draft: string;
  editable: true;
  /** The user sends it on the fault's card; the draft is never submitted by the model. */
  requiresConfirm: true;
}

export interface DraftServiceOptions {
  provider: LlmProvider;
  faults: FaultSource;
  locale: Locale;
}

/**
 * `draft_fault_answer`: writes a reason text the user may edit. It reads the fault and never
 * writes anything (no ledger, no fault, no event); points and outcomes are decided by `rules`.
 */
export class FaultAnswerDraftService {
  constructor(private readonly o: DraftServiceOptions) {}

  async draft(
    userId: string,
    faultId: string,
    evidenceFacts: readonly EvidenceFacts[],
    locale: Locale = this.o.locale,
  ): Promise<FaultAnswerDraft> {
    const fault = await this.o.faults.get(userId, faultId);
    if (!fault) throw new DraftError("not_found");
    if (fault.status === "final") throw new DraftError("fault_final");
    const text = await this.model(userId, fault, evidenceFacts, locale);
    return {
      faultId,
      draft: text || this.template(fault, locale),
      editable: true,
      requiresConfirm: true,
    };
  }

  private async model(
    userId: string,
    fault: FaultSummary,
    facts: readonly EvidenceFacts[],
    locale: Locale,
  ): Promise<string> {
    const instruction = renderMessage({ key: "ai.fault_draft.instruction", params: {} }, locale);
    const rule = renderMessage({ key: "ai.untrusted.rule", params: {} }, locale);
    // Fault facts come from code; the text read from evidence files is untrusted data.
    const lines = [
      `fault_type: ${fault.type}`,
      `occurred_at: ${fault.occurredAt}`,
      ...facts.map((f) =>
        wrapUntrusted(JSON.stringify({ kind: f.kind, time: f.timeText, text: f.text }), "evidence"),
      ),
    ];
    try {
      const response = await this.o.provider.complete({
        system: `${instruction}\n${rule}`,
        userText: lines.join("\n"),
        locale,
        userId,
      });
      // Only the text is used; any tool call the model proposes is ignored.
      return response.text.trim();
    } catch {
      return "";
    }
  }

  private template(fault: FaultSummary, locale: Locale): string {
    return renderMessage(
      { key: "ai.fault_draft.template", params: { type: fault.type, at: fault.occurredAt } },
      locale,
    );
  }
}
