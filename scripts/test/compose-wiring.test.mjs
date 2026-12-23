// Guards the wiring of the compose stack (spec 60, "Sign in"). Every value here is a dummy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(root, path), "utf8");

const BASE = ["infra/docker-compose.yml"];
const DEMO = [...BASE, "infra/docker-compose.cloudflare.yml"];

const signIn = {
  GOOGLE_CLIENT_ID: "dummy-client-id",
  GOOGLE_CLIENT_SECRET: "dummy-client-secret",
  ADMIN_EMAIL: "admin@example.test",
};

/** The resolved compose model. No env file is read, so local values cannot leak in. */
function config(files, extra = {}) {
  const r = spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      ...files.flatMap((f) => ["-f", f]),
      "config",
      "--format",
      "json",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SESSION_SECRET: "dummy",
        CLOUDFLARE_TUNNEL_TOKEN: "dummy",
        DOMAIN: "example.test",
        ...extra,
      },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).services;
}

test("identity receives the Google sign-in settings", () => {
  const env = config(BASE, { ...signIn, WEB_URL: "https://web.example.test" }).identity.environment;
  for (const [name, value] of Object.entries(signIn)) assert.equal(env[name], value, name);
  assert.equal(env.WEB_URL, "https://web.example.test");
});

test("only identity and sync (calendar link, ADR 0067) receive the Google client secret", () => {
  const services = config(BASE, signIn);
  const receivers = Object.entries(services)
    .filter(([, service]) => service.environment?.GOOGLE_CLIENT_SECRET !== undefined)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(receivers, ["identity", "sync"]);
  for (const name of receivers) {
    assert.equal(
      services[name].environment.GOOGLE_CLIENT_SECRET,
      signIn.GOOGLE_CLIENT_SECRET,
      name,
    );
  }
});

test("ingest receives the key that seals bank mail", () => {
  const env = config(BASE, { SECRETS_MASTER_KEY: "dummy-master-key" }).ingest.environment;
  assert.equal(env.SECRETS_MASTER_KEY, "dummy-master-key");
});

test("WEB_URL defaults to the published web address", () => {
  assert.equal(config(BASE).identity.environment.WEB_URL, "http://localhost:3100");
});

test("the demo overlay derives WEB_URL from the public hostname unless it is set", () => {
  const derived = config(DEMO, { APP_SUBDOMAIN: "demo" }).identity.environment.WEB_URL;
  assert.equal(derived, "https://demo.example.test");
  const fallback = config(DEMO).identity.environment.WEB_URL;
  assert.equal(fallback, "https://mywife.example.test");
  const given = config(DEMO, { WEB_URL: "https://other.example.test" }).identity.environment;
  assert.equal(given.WEB_URL, "https://other.example.test");
});

test("the gateway reaches identity and the other services by their compose names", () => {
  const services = config(BASE);
  const names = Object.keys(services).filter((n) => services[n].environment?.PORT);
  const upstreams = names.filter((n) => n !== "gateway");
  assert.equal(upstreams.length, 9);
  for (const name of upstreams) {
    assert.equal(
      services.gateway.environment[`${name.toUpperCase()}_URL`],
      `http://${name}:${services[name].environment.PORT}`,
      name,
    );
  }
});

test("web gets GATEWAY_URL at build time and at run time", () => {
  const web = config(BASE).web;
  assert.equal(web.build.args?.GATEWAY_URL, "http://gateway:4000");
  assert.equal(web.environment.GATEWAY_URL, "http://gateway:4000");
});

test("the web image declares GATEWAY_URL before it builds", () => {
  const build = read("apps/web/Dockerfile").split(/^FROM /m)[1];
  const arg = build.search(/^ARG GATEWAY_URL$/m);
  const env = build.search(/^ENV GATEWAY_URL=\$\{?GATEWAY_URL\}?$/m);
  const run = build.search(/^RUN pnpm --filter @my-wife\/web build$/m);
  assert.ok(arg >= 0 && env > arg && run > env);
});

test("committed files name the sign-in variables without a value", () => {
  const example = read(".env.example");
  for (const name of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ADMIN_EMAIL", "WEB_URL"]) {
    assert.match(example, new RegExp(`^${name}=$`, "m"), name);
  }
  const env = config(BASE).identity.environment;
  for (const name of Object.keys(signIn)) assert.equal(env[name], "", name);
});

test("budget and schedule reach identity, and schedule reaches notify, by compose name", () => {
  const services = config(DEMO);
  const url = (name) => `http://${name}:${services[name].environment.PORT}`;
  assert.equal(services.budget.environment.IDENTITY_URL, url("identity"));
  assert.equal(services.schedule.environment.IDENTITY_URL, url("identity"));
  assert.equal(services.schedule.environment.NOTIFY_URL, url("notify"));
});

test("every service that seals user secrets receives the master key and its rotation values", () => {
  const services = config(BASE, {
    SECRETS_MASTER_KEY: "dummy-master-key",
    SECRETS_KEY_ID: "k2",
    SECRETS_PREVIOUS_KEYS: "k1:dummy-old",
  });
  for (const name of ["identity", "ai", "ingest", "notify", "rules"]) {
    const env = services[name].environment;
    assert.equal(env.SECRETS_MASTER_KEY, "dummy-master-key", name);
    assert.equal(env.SECRETS_KEY_ID, "k2", name);
    assert.equal(env.SECRETS_PREVIOUS_KEYS, "k1:dummy-old", name);
  }
});

test("monitor reaches notify for urgent messages by its compose name", () => {
  const services = config(BASE);
  assert.equal(
    services.monitor.environment.NOTIFY_URL,
    `http://notify:${services.notify.environment.PORT}`,
  );
});
