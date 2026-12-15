import { ListFaultsResponseSchema } from "@my-wife/contracts";
import { getJson, InternalCallError } from "./http";

/** Rules routes behind `/reason`: the fault list (read only). */
export const FAULTS_PATH = "/faults";

export interface FaultSummary {
  id: string;
  type: string;
  status: string;
  /** Set once the fault is final (`accepted`, `partly_accepted`, `kept`, `waived_system`). */
  outcome: string | null;
  points: number;
  occurredAt: string;
  systemCause: string | null;
}

export interface RulesClient {
  /** Newest first. */
  latestFaults(userId: string, limit: number): Promise<FaultSummary[]>;
}

export function createRulesClient(baseUrl: string, fetchFn: typeof fetch = fetch): RulesClient {
  return {
    async latestFaults(userId, limit) {
      const data = await getJson(
        fetchFn,
        "rules",
        `${baseUrl}${FAULTS_PATH}?limit=${limit}`,
        userId,
      );
      const parsed = ListFaultsResponseSchema.parse({ ok: true, data });
      if (!parsed.ok) throw new InternalCallError("rules", 200);
      return parsed.data.faults.map((f) => ({
        id: f.id,
        type: f.type,
        status: f.status,
        outcome: f.outcome,
        points: f.points,
        occurredAt: f.occurredAt,
        systemCause: f.systemCause,
      }));
    },
  };
}
