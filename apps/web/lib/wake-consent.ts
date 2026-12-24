import type { RoutineView } from "@my-wife/contracts";
import { grantConsentOutcome, loadConsents } from "./privacy";
import { changeLevel, type RoutinesUi } from "./routines";
import { isAgreed } from "./settings-privacy";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Only wake-up with the photo method needs the `wake_photo` consent (spec 40 section 3). */
export const needsWakeConsent = (routine: RoutineView): boolean =>
  routine.id === "wake" && routine.commit.method === "photo_challenge";

/**
 * How long "Commit" ignores presses after a grant. The panel gets shorter then, so "Commit" can
 * land under the pointer and take the second half of a double press on "Allow". Longer than the
 * usual 500 ms double-click interval.
 */
const COMMIT_SETTLE_MS = 700;

export interface WakeCommitOptions {
  doFetch?: FetchLike;
  /** Milliseconds from a clock that never goes back. */
  now?: () => number;
  patch: (next: Partial<RoutinesUi>) => void;
  /** Reads the screen again after a saved change. */
  reload: () => Promise<void>;
}

/**
 * The confirmation of raising a level to Commit. For wake-up with a photo it asks for a missing
 * consent first: "Allow" only grants it, and the level changes on a separate "Commit".
 */
export function createWakeCommit({
  doFetch,
  now = () => performance.now(),
  patch,
  reload,
}: WakeCommitOptions) {
  let grantedAt = -Infinity;
  /** Routine whose panel is open or opening. */
  let target: string | null = null;
  /** Raised by every opening and closing; an older request must not show anything after it. */
  let revision = 0;
  let busy = false;

  const dismiss = () => {
    revision += 1;
    target = null;
    patch({ confirmId: null, consent: null });
  };

  /** Runs one write while every other press is ignored. */
  const lock = async (step: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    patch({ busy: true, errorId: null });
    try {
      await step();
    } finally {
      busy = false;
      patch({ busy: false });
    }
  };

  return {
    dismiss,

    open: async (routine: RoutineView) => {
      if (target === routine.id) return;
      dismiss();
      target = routine.id;
      const started = revision;
      let missing = false;
      if (needsWakeConsent(routine)) {
        const read = await loadConsents(doFetch);
        if (started !== revision) return;
        // An unreadable list opens the plain panel: the server still decides on "Commit".
        missing = read.status === "ready" && !isAgreed(read.consents, "wake_photo");
      }
      patch({ confirmId: routine.id, consent: missing ? { errorKey: null } : null });
    },

    allow: async () => {
      if (target === null) return;
      await lock(async () => {
        const started = revision;
        patch({ consent: { errorKey: null } });
        const outcome = await grantConsentOutcome("wake_photo", doFetch);
        if (started !== revision) return;
        if (outcome === "granted") {
          grantedAt = now();
          return patch({ consent: null });
        }
        const errorKey =
          outcome === "outdated"
            ? "onboarding.connect.error.identity.consent_text_outdated"
            : "routines.error.save";
        patch({ consent: { errorKey } });
      });
    },

    commit: async (routine: RoutineView) => {
      if (now() - grantedAt < COMMIT_SETTLE_MS) return;
      await lock(async () => {
        const started = revision;
        const outcome = await changeLevel(routine.id, routine.level, "commit", doFetch);
        if (outcome === "changed") {
          await reload();
          if (started === revision) dismiss();
        } else if (outcome === "consent_required" && needsWakeConsent(routine)) {
          if (started === revision) patch({ consent: { errorKey: null } });
        } else patch({ errorId: routine.id });
      });
    },
  };
}
