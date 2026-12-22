# My Wife

A personal productivity assistant: a web app with a chat bot, built for one person first and then a
group of fewer than 100 friends. Two core features: budget management, and schedule management with
focus monitoring. The users speak Vietnamese.

## Layout

| Path                 | Contents                                                                      |
| -------------------- | ----------------------------------------------------------------------------- |
| `apps/web`           | Next.js PWA                                                                   |
| `apps/dev-runner`    | One Node process that mounts all ten services for development and e2e tests   |
| `apps/e2e`           | Playwright suite (Chromium only, headless)                                    |
| `services/<name>`    | gateway, identity, budget, ingest, schedule, monitor, rules, ai, notify, sync |
| `packages/contracts` | zod schemas for every API, event and enum                                     |
| `packages/*`         | config, service-kit, test-kit                                                 |
| `infra`              | Docker Compose stack (PostgreSQL + pgvector, Redis, NATS JetStream)           |
| `docs`               | Specs (`docs/spec`), ADRs, and the decision log                               |

Start with `CLAUDE.md` (conventions and product principles) and `docs/spec/00-final-decisions.md`
(final decisions and glossary).

## Requirements

Node 22 or newer and pnpm 10. Docker for the shared infrastructure stack.

## Common commands

```sh
pnpm install
pnpm --filter <package> test        # package-scoped test run
pnpm --filter <package> typecheck
pnpm --filter <package> lint
pnpm format:check                   # Prettier is the formatting authority
pnpm dev                            # all services in one process
pnpm generate:service <name>        # new service from templates/service
```

Prefer package-scoped commands. Repository-wide runs use `turbo run <task> --concurrency=2`.

## Manual demo

Click through the web app by hand as the demo account. Not for production. The sign-in helper is a dev-runner and end-to-end test tool only: it is never a button in the web UI (sign-in is Google with an allowlisted address, see `docs/spec/40-identity-onboarding.md`), and `DEMO_LOGIN=1` makes
the dev runner throw at startup when `NODE_ENV=production`. Run each step in its own terminal from
the repository root, in this order:

```sh
pnpm install
pnpm demo:reset                                       # 1. build and print the demo state
pnpm --filter @my-wife/web build                      # 2. production build of the web app (once)
DEMO_LOGIN=1 DEV_RUNNER_NO_NATS=1 pnpm dev            # 3. run all services (ports 4000-4009, sign-in helper on 4100)
pnpm --filter @my-wife/web start -H 127.0.0.1         # 4. run the web app on http://localhost:3000
xdg-open http://localhost:4100/demo-login             # 5. sign in as the demo account and land on the web app
```

To see first-time setup, open `http://localhost:4100/demo-login/onboarding` instead of step 5: it
signs in the made-up account `newcomer@example.test` (locale `vi`, state `onboarding`, no steps
recorded) and lands on `/onboarding`. Restart step 3 to put it back to the start of setup.

`http://localhost:4100/demo-login/connections` signs in `connections@example.test`, which has setup
steps 1 and 2 done and opens at step 3. Everything there is made up and answered inside the runner,
so none of it is a real secret and nothing reaches a provider:

| Field                            | Value                                                                       |
| -------------------------------- | --------------------------------------------------------------------------- |
| API key                          | `sk-ant-demo-made-up-key` (Anthropic, 4 models; every other key is refused) |
| Telegram bot token and username  | `1000000001:demo-made-up-bot-token`, `my_wife_demo_bot`                     |
| Discord token and application id | `demo-made-up-discord-token`, `900000000000000001`                          |
| Discord public key               | `765e36f138e80a624f0052736a158372f6ef518a035b1018e52cee53666c24a0`          |

After the bot is accepted, play your part of the chat in another tab and type the code from the
reply: for Telegram open `http://127.0.0.1:4101/telegram/start` (the Start button); for Discord open
`http://127.0.0.1:4101/discord/link?endpoint=<the URL setup shows>` (the `/link` command). Camera
and calendar work as in the rest of the demo.

The demo account itself already has what Settings shows: the made-up key
`sk-ant-demo-made-up-key-4f2a` (accepted like the one above), tested at 09:12 with its model list, a
linked stand-in Telegram bot and the receiving address `u-7f3m2@in.mywife.example`. Its link does
not stay on the stand-in, so connect a bot before opening `/telegram/start`.

Two more made-up accounts start later in setup. `http://localhost:4100/demo-login/bank-mail` signs in
`bank-mail@example.test`, which has steps 1 to 3 done, a draft first cycle and no bank account, and
opens at step 4. `http://localhost:4100/demo-login/commitment` signs in `commitment@example.test`,
which also has step 4 done (two made-up accounts whose test receipt was read) and opens at step 5.
All of the following is made up:

| Field (step 4)                        | Value                                  |
| ------------------------------------- | -------------------------------------- |
| Forwarding address                    | `u-7f3k9@in.mywife.example`            |
| Gmail confirmation code               | `482 913 771`                          |
| Bank sender address                   | `alerts@bank.example.test`             |
| DKIM domain of the sender map         | `bank.example.test`                    |
| Bank BIN (Vietcombank, from the list) | `970436`                               |
| Account numbers, penalty, spending    | for example `9990001111`, `9990002222` |
| Account holder, mail subject keyword  | `NGUYEN VAN MAU`, `Balance change`     |

After saving the two accounts and starting the test check, open
`http://127.0.0.1:4101/bank/test-receipt` in another tab: the made-up bank mail arrives, passes DKIM
and each waiting account turns to read. The DKIM key is made anew at every start, is kept in memory
only and is trusted only with `DEMO_LOGIN=1`; without it neither these accounts, the key nor the
delivery exists.

Keep `-H 127.0.0.1` in step 4: the demo signs in any email address without a password, and
`next start` listens on all network interfaces by default.

Use `localhost`, not `127.0.0.1`, in the browser: the session cookie is set for the host you open.
`pnpm demo:reset` writes the demo state (cycle, ten schedule blocks, two routines, channel links)
to `.demo/demo-state.json` (override with `DEMO_STATE_FILE`; the folder is ignored by git). The
runner restores that file at startup, so a restart keeps the same cycle, blocks and routines; without
the file it builds a fresh state. Demo settings added since the file was saved are filled in; run
`pnpm demo:reset` to rebuild it completely. The end-to-end suite uses a new temporary state file for
each run and never touches yours. The demo user and its session live in the runner's memory store and
are rewritten at every start. Stop steps 3 and 4 with Ctrl+C. Set `WEB_URL` if the web app runs on
another origin.

With the runner up, `pnpm demo:probe` logs in through `/demo-login` and prints the HTTP status of
every API path the web reads (`PROBE_LOGIN_URL` default http://127.0.0.1:4100, `PROBE_API_URL`
default the gateway at http://127.0.0.1:4000). It never prints the session cookie.

Known gap: the budget and schedule read routes the screens call are not all in place yet, so some
screens show empty states (see issues #244, #247, #271, #273).

Step-by-step verification of the four demo scenarios: `docs/acceptance-guide.md`.

## Contributing

See `CONTRIBUTING.md`.

## License

Not chosen yet; see `LICENSE`.
