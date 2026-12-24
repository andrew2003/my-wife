import type { RoutineView } from "@my-wife/contracts";
import { grantConsentOutcome, loadConsents } from "./privacy";
import {
  changeLevel,
  saveErrorKey,
  deleteRoutine,
  editDraftOf,
  editRequest,
  updateRoutine,
  type EditDraft,
  type RoutinesUi,
} from "./routines";
import { isAgreed } from "./settings-privacy";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Only wake-up with the photo method needs the `wake_photo` consent (spec 40 section 3). */
export const isPhotoWake = (routineId: string, method: string | undefined): boolean =>
  routineId === "wake" && method === "photo_challenge";

/** Of the saved method; the edit panel asks about its draft with `isPhotoWake`. */
export const needsWakeConsent = (routine: RoutineView): boolean =>
  isPhotoWake(routine.id, routine.commit.method);

/**
 * How long a button ignores presses after the panel under it changed. A grant makes the panel
 * shorter, so "Commit" can land under the pointer and take the second half of a double press on
 * "Allow"; the edit panel swaps its actions the same way. Longer than the usual 500 ms
 * double-click interval.
 */
const COMMIT_SETTLE_MS = 700;

export interface WakeConsentOptions {
  doFetch?: FetchLike;
  /** Milliseconds from a clock that never goes back. */
  now?: () => number;
  patch: (next: Partial<RoutinesUi>) => void;
  /** Reads the screen again after a saved change. */
  reload: () => Promise<void>;
}

const grantErrorKey = (outcome: "outdated" | "error") =>
  outcome === "outdated"
    ? "onboarding.connect.error.identity.consent_text_outdated"
    : "routines.error.save";

/** Runs one write at a time; a press during a write is ignored. */
function writeLock(patch: WakeConsentOptions["patch"]) {
  let busy = false;
  return async (step: () => Promise<void>) => {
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
}: WakeConsentOptions) {
  let grantedAt = -Infinity;
  /** Routine whose panel is open or opening. */
  let target: string | null = null;
  /** Raised by every opening and closing; an older request must not show anything after it. */
  let revision = 0;
  const lock = writeLock(patch);

  const dismiss = () => {
    revision += 1;
    target = null;
    patch({ confirmId: null, consent: null });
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
        patch({ consent: { errorKey: grantErrorKey(outcome) } });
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
        } else patch({ errorId: routine.id, errorKey: saveErrorKey(outcome) });
      });
    },
  };
}

/**
 * The edit panel of a routine. Switching a committed wake-up to the photo method without the
 * consent is refused by the server; the panel then asks: "Allow" only grants, and the changes
 * are saved on a separate "Done".
 */
export function createWakeEdit({
  doFetch,
  now = () => performance.now(),
  patch,
  reload,
}: WakeConsentOptions) {
  const lock = writeLock(patch);
  /** Routine whose edit panel is open. */
  let editing: string | null = null;
  let asking = false;
  /** Raised when a panel opens or closes; an older save must not close a newer panel. */
  let panel = 0;
  /** Raised when the consent step is left; an older answer must not show it again. */
  let step = 0;
  let askedAt = -Infinity;
  let grantedAt = -Infinity;
  let cancelledAt = -Infinity;
  const settling = (since: number) => now() - since < COMMIT_SETTLE_MS;

  const leaveStep = () => {
    step += 1;
    asking = false;
    patch({ editConsent: null });
  };

  const show = (routine: RoutineView | null, shownName = "") => {
    panel += 1;
    leaveStep();
    editing = routine?.id ?? null;
    patch({
      editId: editing,
      editDraft: routine ? editDraftOf(routine, shownName) : null,
      errorId: null,
    });
  };

  return {
    toggle: (routine: RoutineView, shownName: string) =>
      show(editing === routine.id ? null : routine, shownName),

    /** Follows the edits of the draft, which the screen keeps. */
    change: (next: Partial<EditDraft>) => {
      if (next.method !== undefined && next.method !== "photo_challenge") leaveStep();
    },

    done: async (routine: RoutineView, shownName: string, draft: EditDraft) => {
      if (settling(grantedAt)) return;
      const body = editRequest(routine, shownName, draft);
      if (!body) return patch({ errorId: routine.id, errorKey: null });
      if (Object.keys(body).length === 0) return show(null);
      await lock(async () => {
        const startedPanel = panel;
        const startedStep = step;
        const outcome = await updateRoutine(routine.id, body, doFetch);
        if (outcome === "changed") {
          await reload();
          if (startedPanel === panel) show(null);
        } else if (
          outcome === "consent_required" &&
          isPhotoWake(routine.id, body.commit?.method) &&
          startedStep === step
        ) {
          asking = true;
          askedAt = now();
          patch({ editConsent: { errorKey: null } });
        } else patch({ errorId: routine.id, errorKey: saveErrorKey(outcome) });
      });
    },

    allow: async () => {
      // The second half of a double press on "Done" must not grant the consent.
      if (!asking || settling(askedAt)) return;
      await lock(async () => {
        const started = step;
        patch({ editConsent: { errorKey: null } });
        const outcome = await grantConsentOutcome("wake_photo", doFetch);
        if (outcome === "granted") grantedAt = now();
        if (started !== step) return;
        if (outcome === "granted") return leaveStep();
        patch({ editConsent: { errorKey: grantErrorKey(outcome) } });
      });
    },

    cancel: () => {
      cancelledAt = now();
      leaveStep();
    },

    /** Delete has no confirmation, and it takes the place of "Cancel" and sits after "Allow". */
    remove: async (id: string) => {
      if (settling(grantedAt) || settling(cancelledAt)) return;
      await lock(async () => {
        const started = panel;
        if (!(await deleteRoutine(id, doFetch))) return patch({ errorId: id, errorKey: null });
        await reload();
        if (started === panel) show(null);
      });
    },
  };
}
