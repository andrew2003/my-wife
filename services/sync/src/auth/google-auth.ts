import type { CalendarReturnDestination } from "@my-wife/contracts";
import { randomBytes } from "node:crypto";
import { decryptToken, encryptToken } from "./token-crypto";

/** Prefix of an OAuth state whose flow started on the calendar screen. */
export const CALENDAR_SCREEN_STATE = "calendar.";

export type SyncTarget = "sheets" | "calendar";
export type SyncLinkState = "unlinked" | "linking" | "ready" | "syncing" | "error" | "revoked";

/** Narrow scope: only files the app created or the user opened with it. */
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
/** Creates the dedicated calendar and reads and writes events only in calendars the app made. */
export const CALENDAR_APP_CREATED_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";

/** Lets the app read the address of the linked account, shown on the calendar screen. */
export const EMAIL_SCOPE = "email";

const SCOPES: Record<SyncTarget, string[]> = {
  sheets: [DRIVE_FILE_SCOPE],
  calendar: [CALENDAR_APP_CREATED_SCOPE, EMAIL_SCOPE],
};

export type TestWriteContext = {
  /** The dedicated calendar of an earlier link, if any. */
  calendarId?: string;
  saveCalendarId(id: string): Promise<void>;
};

/** Port to Google; the real HTTP client implements it, tests use a fake. */
export interface GoogleOAuthClient {
  buildAuthorizationUrl(p: { scopes: string[]; state: string }): string;
  exchangeCode(code: string): Promise<{ refreshToken: string; accessToken: string }>;
  /** A cheap write that proves the granted access works. */
  testWrite(target: SyncTarget, accessToken: string, ctx?: TestWriteContext): Promise<void>;
  refreshAccessToken(refreshToken: string): Promise<{ accessToken: string }>;
  revoke(refreshToken: string): Promise<void>;
  /** The address of the signed-in account, or null; a client without it gives no address. */
  readAccountEmail?(accessToken: string): Promise<string | null>;
}

export type LinkRecord = {
  userId: string;
  target: SyncTarget;
  state: SyncLinkState;
  pendingState: string | null;
  /** Encrypted at rest; never leaves the service. */
  refreshTokenEnc: string | null;
  lastSyncedAt: string | null;
  maskTitles: boolean;
  /** The dedicated calendar the app created in the user's account. */
  calendarId?: string;
  /** The linked account's address, encrypted at rest like the token. */
  accountEmailEnc?: string | null;
};

export interface LinkStore {
  get(userId: string, target: SyncTarget): Promise<LinkRecord | undefined>;
  put(record: LinkRecord): Promise<void>;
  list(userId: string): Promise<LinkRecord[]>;
}

export class InMemoryLinkStore implements LinkStore {
  private rows = new Map<string, LinkRecord>();
  async get(userId: string, target: SyncTarget) {
    return this.rows.get(`${userId}:${target}`);
  }
  async put(record: LinkRecord) {
    this.rows.set(`${record.userId}:${record.target}`, { ...record });
  }
  async list(userId: string) {
    return [...this.rows.values()].filter((r) => r.userId === userId);
  }
  /** Test helper: the raw stored rows. */
  dump(): LinkRecord[] {
    return [...this.rows.values()];
  }
}

export class SyncAuthError extends Error {
  constructor(
    public readonly code:
      "consent_required" | "invalid_state" | "link_failed" | "test_event_failed",
  ) {
    super(code);
  }
}

/** Public view of a link: no token material. */
export type LinkStatus = {
  target: SyncTarget;
  state: SyncLinkState;
  lastSyncedAt: string | null;
  maskTitles: boolean;
};

const toStatus = (r: LinkRecord): LinkStatus => ({
  target: r.target,
  state: r.state,
  lastSyncedAt: r.lastSyncedAt,
  maskTitles: r.maskTitles,
});

export type GoogleAuthDeps = {
  google: GoogleOAuthClient;
  store: LinkStore;
  encryptionKey: string;
  /** True while the user's `google_sync` consent is granted. */
  hasConsent(userId: string): Promise<boolean>;
  /** Called once a link reached `ready` (the test write worked). */
  onConnected?(userId: string, target: SyncTarget): Promise<void> | void;
};

export class GoogleAuthService {
  constructor(private readonly deps: GoogleAuthDeps) {}

  async start(
    userId: string,
    target: SyncTarget,
    _now: Date,
    returnTo?: CalendarReturnDestination,
  ): Promise<{ authorizationUrl: string; state: string }> {
    if (!(await this.deps.hasConsent(userId))) throw new SyncAuthError("consent_required");
    // The destination travels in the state, which must match the stored one exactly.
    const random = randomBytes(24).toString("base64url");
    const state = returnTo === "calendar" ? `${CALENDAR_SCREEN_STATE}${random}` : random;
    const prev = await this.deps.store.get(userId, target);
    await this.deps.store.put({
      userId,
      target,
      state: "linking",
      pendingState: state,
      refreshTokenEnc: null,
      lastSyncedAt: prev?.lastSyncedAt ?? null,
      maskTitles: prev?.maskTitles ?? false,
      calendarId: prev?.calendarId,
      accountEmailEnc: null,
    });
    const authorizationUrl = this.deps.google.buildAuthorizationUrl({
      scopes: SCOPES[target],
      state,
    });
    return { authorizationUrl, state };
  }

  async complete(
    userId: string,
    target: SyncTarget,
    code: string,
    state: string,
    _now: Date,
  ): Promise<LinkStatus> {
    const link = await this.deps.store.get(userId, target);
    if (!link || link.state !== "linking" || !link.pendingState || link.pendingState !== state) {
      throw new SyncAuthError("invalid_state");
    }
    if (!(await this.deps.hasConsent(userId))) throw new SyncAuthError("consent_required");
    let calendarId = link.calendarId;
    const failed = async (code: "link_failed" | "test_event_failed") => {
      await this.deps.store.put({ ...link, calendarId, state: "error", pendingState: null });
      return new SyncAuthError(code);
    };
    let tokens: { refreshToken: string; accessToken: string };
    try {
      tokens = await this.deps.google.exchangeCode(code);
    } catch {
      throw await failed("link_failed");
    }
    try {
      await this.deps.google.testWrite(target, tokens.accessToken, {
        calendarId,
        saveCalendarId: async (id) => {
          calendarId = id;
        },
      });
    } catch {
      throw await failed("test_event_failed");
    }
    const email = await this.readEmail(target, tokens.accessToken);
    const next: LinkRecord = {
      ...link,
      calendarId,
      state: "ready",
      pendingState: null,
      refreshTokenEnc: encryptToken(tokens.refreshToken, this.deps.encryptionKey),
      accountEmailEnc: email ? encryptToken(email, this.deps.encryptionKey) : null,
    };
    await this.deps.store.put(next);
    await this.deps.onConnected?.(userId, target);
    return toStatus(next);
  }

  /** The address is for display only, so failing to read it never fails a connection. */
  private async readEmail(target: SyncTarget, accessToken: string): Promise<string | null> {
    if (target !== "calendar") return null;
    try {
      return (await this.deps.google.readAccountEmail?.(accessToken)) ?? null;
    } catch {
      return null;
    }
  }

  /** The user refused on Google's screen: true when `state` was the pending one. */
  async abort(userId: string, target: SyncTarget, state: string): Promise<boolean> {
    const link = await this.deps.store.get(userId, target);
    if (!link || link.state !== "linking" || !link.pendingState || link.pendingState !== state) {
      return false;
    }
    await this.deps.store.put({ ...link, state: "error", pendingState: null });
    return true;
  }

  /**
   * Drops the tokens of one link. They are not revoked at Google: that would end the whole
   * grant, the other link included.
   */
  async disconnect(userId: string, target: SyncTarget): Promise<void> {
    const link = await this.deps.store.get(userId, target);
    if (!link) return;
    await this.deps.store.put({
      ...link,
      state: "unlinked",
      pendingState: null,
      refreshTokenEnc: null,
      accountEmailEnc: null,
    });
  }

  async status(userId: string): Promise<{ links: LinkStatus[] }> {
    return { links: (await this.deps.store.list(userId)).map(toStatus) };
  }

  /**
   * Returns a fresh access token for an internal Google call, or null when the
   * link is not usable. Consent is checked before anything else, so a revoked
   * consent never reaches Google.
   */
  async accessToken(userId: string, target: SyncTarget): Promise<string | null> {
    const link = await this.deps.store.get(userId, target);
    if (!link || link.state === "revoked" || !link.refreshTokenEnc) return null;
    if (!(await this.deps.hasConsent(userId))) {
      await this.markRevoked(link);
      return null;
    }
    const refresh = decryptToken(link.refreshTokenEnc, this.deps.encryptionKey);
    return (await this.deps.google.refreshAccessToken(refresh)).accessToken;
  }

  /** Consent revoked (event `consent.revoked`): drop the tokens, no further writes. */
  async revokeConsent(userId: string): Promise<void> {
    for (const link of await this.deps.store.list(userId)) await this.markRevoked(link);
  }

  private async markRevoked(link: LinkRecord): Promise<void> {
    await this.deps.store.put({
      ...link,
      state: "revoked",
      pendingState: null,
      refreshTokenEnc: null,
      accountEmailEnc: null,
    });
  }
}
