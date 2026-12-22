/** The privacy section of Settings: the seven consents, the camera and the retention numbers. */
import {
  CONSENT_KINDS,
  GetSettingsResponseSchema,
  REQUIRED_CONSENTS,
  SETTINGS,
  type ConsentKind,
} from "@my-wife/contracts";
import {
  consentTextVersion,
  grantConsent,
  loadConsents,
  revokeConsentOutcome,
  type ConsentRecord,
} from "./privacy";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface CameraAccess {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  /**
   * Reports the camera permission now and on every change; resolves with the unsubscribe. A
   * browser that cannot tell never reports.
   */
  watch: (onState: (state: PermissionState) => void) => Promise<() => void>;
}

const NUMBER_KEYS = {
  wakePhotoHours: "routine.retention.failed_wake_photo_hours",
  evidenceDays: "evidence.retention_days",
  mailDays: "ingest.mail_retention_days",
} as const;

export type Retention = Record<keyof typeof NUMBER_KEYS, number>;

/** The user's value, or the registry default when it is missing or invalid. */
function numberOf(name: keyof Retention, values: Record<string, unknown>): number {
  const setting = SETTINGS[NUMBER_KEYS[name]];
  const parsed = setting.schema.safeParse(values[NUMBER_KEYS[name]]);
  return parsed.success ? parsed.data : setting.default;
}

export interface PrivacyState {
  status: "loading" | "ready" | "error";
  agreed: Record<ConsentKind, boolean>;
  retention: Retention;
  /** The row that waits for an answer; one at a time. */
  busy: ConsentKind | null;
  /** At most one line under a row, gone on the next press of that row. */
  lines: Partial<Record<ConsentKind, string>>;
  cameraBlocked: boolean;
  /** "Grant camera permission again" was refused in this visit. */
  cameraRefused: boolean;
}

/** A consent counts when it is not revoked and was given to the current text. */
export const isAgreed = (records: readonly ConsentRecord[], kind: ConsentKind): boolean =>
  records.some(
    (r) => r.kind === kind && r.revokedAt === null && r.textVersion >= consentTextVersion(kind),
  );

const agreedMap = (records: readonly ConsentRecord[]) =>
  Object.fromEntries(CONSENT_KINDS.map((kind) => [kind, isAgreed(records, kind)])) as Record<
    ConsentKind,
    boolean
  >;

async function loadValues(doFetch: FetchLike): Promise<Record<string, unknown> | null> {
  try {
    const res = await doFetch("/api/settings", { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = GetSettingsResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok ? parsed.data.data.values : null;
  } catch {
    return null;
  }
}

const REFUSED = new Set(["NotAllowedError", "SecurityError"]);
const NO_CAMERA = new Set(["NotFoundError", "OverconstrainedError"]);
const SAVE_FAILED = "settings.save_failed";

export function createPrivacyStore(
  onChange: (state: PrivacyState) => void,
  deps: { fetch?: FetchLike; camera: CameraAccess },
) {
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  let denied = false;
  let unwatch: (() => void) | undefined;
  let stopped = false;
  let state: PrivacyState = {
    status: "loading",
    agreed: agreedMap([]),
    retention: {
      wakePhotoHours: numberOf("wakePhotoHours", {}),
      evidenceDays: numberOf("evidenceDays", {}),
      mailDays: numberOf("mailDays", {}),
    },
    busy: null,
    lines: {},
    cameraBlocked: false,
    cameraRefused: false,
  };
  const set = (patch: Partial<PrivacyState>) => {
    state = { ...state, ...patch };
    onChange(state);
  };

  const load = async (): Promise<void> => {
    set({ status: "loading" });
    const [consents, values] = await Promise.all([loadConsents(doFetch), loadValues(doFetch)]);
    if (consents.status === "error" || values === null) return set({ status: "error" });
    set({
      status: "ready",
      agreed: agreedMap(consents.consents),
      retention: {
        wakePhotoHours: numberOf("wakePhotoHours", values),
        evidenceDays: numberOf("evidenceDays", values),
        mailDays: numberOf("mailDays", values),
      },
    });
  };

  /** Marks the row busy and clears its line; false while another row waits. */
  const begin = (kind: ConsentKind): boolean => {
    if (state.busy) return false;
    const lines = { ...state.lines };
    delete lines[kind];
    set({ busy: kind, lines });
    return true;
  };
  const finish = (kind: ConsentKind, on: boolean | null, line?: string) =>
    set({
      busy: null,
      ...(on === null ? {} : { agreed: { ...state.agreed, [kind]: on } }),
      ...(line ? { lines: { ...state.lines, [kind]: line } } : {}),
    });

  const grant = async (kind: ConsentKind) => {
    if (await grantConsent(kind, doFetch)) finish(kind, true);
    else finish(kind, null, SAVE_FAILED);
  };

  /** Asks the browser for the camera and lets go of it at once; nothing is shown or sent. */
  const grantCamera = async (): Promise<void> => {
    if (!begin("camera")) return;
    try {
      const stream = await deps.camera.getUserMedia({ video: true });
      for (const track of stream.getTracks()) track.stop();
    } catch (error) {
      const { name } = error as Error;
      if (REFUSED.has(name)) {
        set({ cameraRefused: true, cameraBlocked: true });
        return finish("camera", null);
      }
      return finish(
        "camera",
        null,
        NO_CAMERA.has(name) ? "settings.privacy.camera_missing" : SAVE_FAILED,
      );
    }
    denied = false;
    set({ cameraRefused: false, cameraBlocked: false });
    if (state.agreed.camera) finish("camera", null);
    else await grant("camera");
  };

  const toggle = async (kind: ConsentKind): Promise<void> => {
    const on = state.agreed[kind] && !(kind === "camera" && state.cameraBlocked);
    if (kind === "camera" && !on) return grantCamera();
    if (!begin(kind)) return;
    if (!on) return grant(kind);
    if ((REQUIRED_CONSENTS as readonly ConsentKind[]).includes(kind))
      return finish(kind, null, "privacy.consent.required_notice");
    const outcome = await revokeConsentOutcome(kind, doFetch);
    if (outcome === "revoked") return finish(kind, false);
    finish(
      kind,
      null,
      outcome === "required" && kind === "wake_photo"
        ? "settings.privacy.wake_commit"
        : SAVE_FAILED,
    );
  };

  const watchCamera = async () => {
    try {
      const off = await deps.camera.watch((permission) => {
        denied = permission === "denied";
        // A change in the browser replaces what an earlier refusal told us.
        set({ cameraBlocked: denied, cameraRefused: false });
      });
      if (stopped) off();
      else unwatch = off;
    } catch {
      // a browser that cannot report the camera state is not blocked
    }
  };

  return {
    state: () => state,
    load,
    start: async () => {
      stopped = false;
      await Promise.all([watchCamera(), load()]);
    },
    stop: () => {
      stopped = true;
      unwatch?.();
    },
    toggle,
    grantCamera,
  };
}
