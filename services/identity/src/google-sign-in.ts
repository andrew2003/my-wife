import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Google sign-in provider port (ADR 0044). The real one talks to Google; the fake serves demos and tests. */
export type GoogleSignIn = {
  /** Where the browser is sent to sign in. */
  authorizationUrl(p: {
    state: string;
    nonce: string;
    codeChallenge: string;
    redirectUri: string;
  }): string;
  /** Trades the one-time code for the verified address; null on any failure. */
  exchange(p: {
    code: string;
    codeVerifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<{ email: string } | null>;
};

export const OAUTH_COOKIE = "mw_oauth";
export const OAUTH_TTL_SECONDS = 600;

export type OAuthBinding = { state: string; nonce: string; verifier: string; exp: number };

export function newOAuthBinding(now: Date): OAuthBinding {
  return {
    state: randomBytes(24).toString("base64url"),
    nonce: randomBytes(24).toString("base64url"),
    verifier: randomBytes(48).toString("base64url"),
    exp: Math.floor(now.getTime() / 1000) + OAUTH_TTL_SECONDS,
  };
}

export const pkceChallenge = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

const mac = (body: string, secret: string) =>
  createHmac("sha256", secret).update(`oauth.${body}`).digest("base64url");

/** The binding travels in an httpOnly cookie, signed so it cannot be forged. */
export function sealBinding(binding: OAuthBinding, secret: string): string {
  const body = Buffer.from(JSON.stringify(binding)).toString("base64url");
  return `${body}.${mac(body, secret)}`;
}

export function openBinding(value: string, secret: string, now: Date): OAuthBinding | null {
  const [body, given] = value.split(".");
  if (!body || !given) return null;
  const a = Buffer.from(given);
  const b = Buffer.from(mac(body, secret));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString()) as OAuthBinding;
    return parsed.exp * 1000 > now.getTime() ? parsed : null;
  } catch {
    return null;
  }
}

/** Fake provider: the code is `fake:<email>`; any other code fails. Never allowed in production. */
export function createFakeGoogleSignIn(email = "demo@example.com"): GoogleSignIn {
  return {
    authorizationUrl: ({ state, redirectUri }) =>
      `${redirectUri}?${new URLSearchParams({ code: `fake:${email}`, state })}`,
    exchange: async ({ code }) =>
      code.startsWith("fake:") && code.length > 5 ? { email: code.slice(5) } : null,
  };
}

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export function createRealGoogleSignIn(
  clientId: string,
  clientSecret: string,
  doFetch: typeof fetch = fetch,
): GoogleSignIn {
  return {
    authorizationUrl: ({ state, nonce, codeChallenge, redirectUri }) =>
      `${AUTH_URL}?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email",
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      })}`,
    async exchange({ code, codeVerifier, nonce, redirectUri }) {
      try {
        const res = await doFetch(TOKEN_URL, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: "authorization_code",
            code_verifier: codeVerifier,
          }),
        });
        if (!res.ok) return null;
        const idToken = ((await res.json()) as { id_token?: string }).id_token;
        const body = idToken?.split(".")[1];
        if (!body) return null;
        // The token comes straight from Google's token endpoint over TLS, so claims are checked, not the signature.
        const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as {
          iss?: string;
          aud?: string;
          exp?: number;
          nonce?: string;
          email?: string;
          email_verified?: boolean | string;
        };
        const issuerOk =
          claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
        const verified = claims.email_verified === true || claims.email_verified === "true";
        if (!issuerOk || claims.aud !== clientId || claims.nonce !== nonce) return null;
        if (!claims.exp || claims.exp * 1000 <= Date.now()) return null;
        if (!verified || !claims.email) return null;
        return { email: claims.email };
      } catch {
        return null;
      }
    },
  };
}

/**
 * Chooses the provider from the environment. `GOOGLE_SIGN_IN=fake` is refused in production.
 * Returns undefined when sign-in is not configured.
 */
export function createGoogleSignInFromEnv(
  env: Record<string, string | undefined>,
): GoogleSignIn | undefined {
  if (env.GOOGLE_SIGN_IN === "fake") {
    if (env.NODE_ENV === "production") {
      throw new Error("GOOGLE_SIGN_IN=fake is not allowed when NODE_ENV=production");
    }
    return createFakeGoogleSignIn(env.GOOGLE_FAKE_EMAIL || undefined);
  }
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    return createRealGoogleSignIn(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  }
  return undefined;
}
