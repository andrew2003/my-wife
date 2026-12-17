import Fastify from "fastify";
import type { IdentityStore } from "@my-wife/identity";
import {
  createDemoWorld,
  DEMO_USER_ID,
  demoStateStoreFromEnv,
  ensureDemoState,
} from "./demo-state";
import {
  DEMO_BANK_MAIL_USER_ID,
  DEMO_COMMITMENT_USER_ID,
  DEMO_CONNECTIONS_USER_ID,
  DEMO_ONBOARDING_USER_ID,
  seedOnboardingAccount,
} from "./demo-onboarding";
import { sign } from "./e2e-session";

export const DEMO_SESSION_ID = "0190a0a0-0000-7000-8000-0000000000d3";
export const DEMO_LOGIN_PORT = 4100;
const DEMO_ONBOARDING_SESSION_ID = "0190a0a0-0000-7000-8000-0000000000e2";
const DEMO_CONNECTIONS_SESSION_ID = "0190a0a0-0000-7000-8000-0000000000e4";
const DEMO_BANK_MAIL_SESSION_ID = "0190a0a0-0000-7000-8000-0000000000e6";
const DEMO_COMMITMENT_SESSION_ID = "0190a0a0-0000-7000-8000-0000000000e8";
const SESSION_DAYS = 30;
const COOKIE = "mw_session";

export type DemoLogin = {
  /** Base URL of the sign-in helper, for example http://127.0.0.1:4100. */
  url: string;
  stop(): Promise<void>;
};

export type DemoLoginOptions = {
  env: Record<string, string | undefined>;
  store: IdentityStore;
  secret: string;
  now: Date;
  /** Listen port; 0 lets the OS pick (tests). */
  port?: number;
};

/**
 * Manual demo sign-in (#292): with DEMO_LOGIN=1 it resets the demo accounts in the given store,
 * saves one session each and serves GET /demo-login (the demo user), GET
 * /demo-login/onboarding (the account before first-time setup), GET /demo-login/connections,
 * /demo-login/bank-mail and /demo-login/commitment (the accounts at setup steps 3, 4 and 5) on
 * 127.0.0.1. Each sets that
 * session as the normal `mw_session` cookie and redirects to WEB_URL. Returns undefined when
 * the flag is unset. Throws at startup when NODE_ENV is production. A cookie value is only
 * ever sent in the Set-Cookie header of that response and is never logged.
 */
export async function prepareDemoLogin(opts: DemoLoginOptions): Promise<DemoLogin | undefined> {
  const { env, store, secret, now } = opts;
  if (env.DEMO_LOGIN !== "1") return undefined;
  if (env.NODE_ENV === "production") {
    throw new Error("DEMO_LOGIN must not be set when NODE_ENV is production");
  }
  const webUrl = new URL(env.WEB_URL ?? "http://localhost:3000").toString();

  await ensureDemoState({ store, world: createDemoWorld(demoStateStoreFromEnv(env)), now });
  await seedOnboardingAccount(store, now);
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86_400_000);
  const exp = Math.floor(expiresAt.getTime() / 1000);
  const session = async (userId: string, id: string) => {
    await store.saveSession({
      id,
      userId,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      revokedAt: null,
    });
    return sign({ sub: userId, sid: id, exp }, secret);
  };
  // Where the Google sign-in sends an account that is still in setup.
  const setupUrl = `${webUrl.replace(/\/$/, "")}/onboarding`;
  const logins = [
    { path: "/demo-login", value: await session(DEMO_USER_ID, DEMO_SESSION_ID), to: webUrl },
    {
      path: "/demo-login/onboarding",
      value: await session(DEMO_ONBOARDING_USER_ID, DEMO_ONBOARDING_SESSION_ID),
      to: setupUrl,
    },
    {
      path: "/demo-login/connections",
      value: await session(DEMO_CONNECTIONS_USER_ID, DEMO_CONNECTIONS_SESSION_ID),
      to: setupUrl,
    },
    {
      path: "/demo-login/bank-mail",
      value: await session(DEMO_BANK_MAIL_USER_ID, DEMO_BANK_MAIL_SESSION_ID),
      to: setupUrl,
    },
    {
      path: "/demo-login/commitment",
      value: await session(DEMO_COMMITMENT_USER_ID, DEMO_COMMITMENT_SESSION_ID),
      to: setupUrl,
    },
  ];

  const app = Fastify({ logger: false });
  for (const { path, value, to } of logins) {
    app.get(path, async (_req, reply) => {
      const maxAge = SESSION_DAYS * 86_400;
      return reply
        .header(
          "set-cookie",
          `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`,
        )
        .header("cache-control", "no-store")
        .redirect(to, 302);
    });
  }
  await app.listen({ host: "127.0.0.1", port: opts.port ?? DEMO_LOGIN_PORT });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : DEMO_LOGIN_PORT;
  return { url: `http://127.0.0.1:${port}`, stop: () => app.close() };
}
