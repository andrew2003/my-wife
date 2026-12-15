import type { CaptureOutcome } from "./capture";

/**
 * What `/reason` acts on. It wraps the rules fault list (read only). Appeals are opened in the
 * app, never from chat; the model is never involved and no penalty or fault point is changed
 * from here.
 */
export interface RulesPorts {
  /** Newest first. */
  latestFaults(
    userId: string,
    limit: number,
  ): Promise<
    {
      id: string;
      type: string;
      status: string;
      points: number;
      occurredAt: string;
      systemCause: string | null;
    }[]
  >;
}

export interface RulesContext {
  userId: string;
  args: string[];
  rules: RulesPorts | undefined;
}

const refused = (
  key: string,
  reason: NonNullable<CaptureOutcome["reason"]>,
  params: CaptureOutcome["reply"]["params"] = {},
): CaptureOutcome => ({ status: "refused", reply: { key, params }, reason });

const unavailable = (): CaptureOutcome => refused("commands.not_available", "not_allowed");
const failed = (): CaptureOutcome => refused("commands.capture.failed", "not_allowed");

async function guarded(run: () => Promise<CaptureOutcome>): Promise<CaptureOutcome> {
  try {
    return await run();
  } catch {
    // Never echo the error: it could carry user text.
    return failed();
  }
}

export const RULES_HANDLERS: Record<string, (ctx: RulesContext) => Promise<CaptureOutcome>> = {
  /** `/reason`: shows where the newest fault stands. Giving a reason happens in the app. */
  async reason({ rules, userId, args }) {
    if (!rules) return unavailable();
    if (args.length > 0) return refused("commands.reason.use_app", "not_allowed");
    return guarded(async (): Promise<CaptureOutcome> => {
      const [latest] = await rules.latestFaults(userId, 1);
      if (!latest) return { status: "ok", reply: { key: "commands.reason.none", params: {} } };
      return {
        status: "ok",
        reply: {
          key: "commands.reason.show",
          params: {
            type: latest.type,
            status: latest.status,
            points: latest.points,
            cause: latest.systemCause ?? "-",
          },
        },
      };
    });
  },
};
