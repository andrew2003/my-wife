import {
  MemorySampleBudgetStore,
  MemoryWeeklyMenuStore,
  startUnknownDeadlineScheduler,
} from "@my-wife/budget";
import type { EventEnvelope } from "@my-wife/contracts";
import { loadConfig } from "@my-wife/config";
import { createMemoryStore } from "@my-wife/identity";
import { MemoryBankMailStore, MemoryIngestStore } from "@my-wife/ingest";
import {
  createMemorySessionStore as createMonitoringSessionStore,
  startMonitorJobs,
} from "@my-wife/monitor";
import {
  createBudgetReaders,
  createUserSettingsReaders,
  InMemoryContractStore,
  InMemoryCycleContractStore,
  InMemoryFaultStore,
  InMemoryPenaltyDebtStore,
  InMemoryPenaltyStore,
  InMemoryRewardStore,
  InMemoryWeeklyPenaltyStore,
} from "@my-wife/rules";
import {
  createMemoryLedgerStore,
  createMemoryPlanStore,
  createMemoryRoutineStore,
  createMemorySessionStore,
  createMemoryWakeStore,
  createTimetableRows,
  startScheduledJobs,
  type ScheduleDemoStores,
} from "@my-wife/schedule";
import { connectNats } from "@my-wife/service-kit";
import {
  createActionItemPublisher,
  createDemoCalendar,
  InMemoryChosenProviders,
  InMemoryAppleCredentialStore,
  InMemoryLinkStore,
  seedDemoCalendar,
  seedDemoSheetsLink,
} from "@my-wife/sync";
import { InMemoryMemoryStore, loadSummaryJobConfig, startSummaryJob } from "@my-wife/ai";
import { aiDemoOptions } from "./ai-options";
import { seedDemoMemories } from "./demo-memories";
import { createDemoSleepStore, seedDemoRoutineCards, seedDemoRoutineFacts } from "./demo-routines";
import { InMemoryInbox } from "@my-wife/notify";
import { seedDemoActionItems } from "./demo-action-items";
import {
  createDemoNotifyClock,
  DEMO_QUESTION_TIME,
  localTimeToday,
  narrowDemoQuestion,
  readLateTaskName,
  seedDemoInbox,
} from "./demo-inbox";
import { createDemoBankMail } from "./demo-bank-mail";
import { demoClockFromEnv } from "./demo-clock";
import { seedDemoData } from "./demo-data";
import { demoGoogleAccount } from "./offline-calendar";
import { seedDemoWantDeductionOrder } from "./demo-want-order";
import { withDemoRewardCategory } from "./demo-faults";
import { seedDemoFocusStarts } from "./demo-focus";
import { demoConfigEnv, startDemoFakes } from "./demo-fakes";
import { seedDemoMainConnections } from "./demo-main-connections";
import { prepareDemoLogin } from "./demo-login";
import { DEMO_BANK_MAIL_USER_ID, publishConnectionsSetup } from "./demo-onboarding";
import { seedDemoSetupServices } from "./demo-setup";
import { DEMO_USER_ID } from "./demo-state";
import { submitDemoBalanceSnapshots } from "./demo-unusual";
import { seedE2eSession } from "./e2e-session";
import { mountBudgetTick, mountNoticeTick, startAll, type Runner } from "./runner";

const config = loadConfig({
  SESSION_SECRET: "dev-only-secret-dev-only-secret-0000",
  ...process.env,
  ...demoConfigEnv(process.env),
});
const store = createMemoryStore();
// Lets a test start the whole runner beside a running one.
const ephemeralPorts = process.env.DEV_RUNNER_EPHEMERAL_PORTS === "1";
// Throws at startup when misconfigured; does nothing unless E2E_SEED_SESSION=1.
await seedE2eSession({ env: process.env, store, secret: config.sessionSecret, now: new Date() });
// Throws at startup in production; does nothing unless DEMO_LOGIN=1 (#292).
const demoLogin = await prepareDemoLogin({
  env: process.env,
  store,
  secret: config.sessionSecret,
  now: new Date(),
  ...(ephemeralPorts ? { port: 0 } : {}),
});
// The demo user gets data behind every read path, so each screen answers 200 after /demo-login.
const budgetStore = new MemorySampleBudgetStore();
const menuStore = new MemoryWeeklyMenuStore();
const planStore = createMemoryPlanStore();
const scheduleStores: ScheduleDemoStores = {
  sessions: createMemorySessionStore(),
  wake: createMemoryWakeStore(),
  routines: createMemoryRoutineStore(),
  ledger: createMemoryLedgerStore(),
  timetableRows: createTimetableRows(),
};
// DEMO_NOW pins the simulated time, as for `pnpm demo:reset`; DEMO_CLOCK_START starts a running one.
const demoClock = demoClockFromEnv(process.env);
const now = () => demoClock.now();
// True when a simulated time is set; the services then read it instead of their own clock.
const demoNow = demoClock.mode !== "real";
const sleepStore = createDemoSleepStore();
const receiptStore = new MemoryIngestStore();
const bankMailStore = new MemoryBankMailStore();
const penaltyStore = new InMemoryPenaltyStore();
const weeklyPenaltyStore = new InMemoryWeeklyPenaltyStore();
const faultStore = new InMemoryFaultStore();
const penaltyDebtStore = new InMemoryPenaltyDebtStore();
const rewardStore = new InMemoryRewardStore();
const contractStore = new InMemoryContractStore();
const cycleContractStore = new InMemoryCycleContractStore();
// The seed runs before the services listen, so its ask events wait until the runner is up.
const seededAsks: EventEnvelope[] = [];
if (demoLogin) {
  await seedDemoData({
    userId: DEMO_USER_ID,
    now,
    locale: config.uiLanguage,
    budget: { store: budgetStore, menus: menuStore },
    planStore,
    schedule: scheduleStores,
    receipts: receiptStore,
    bankMail: bankMailStore,
    penalties: penaltyStore,
    weeklyPenalties: weeklyPenaltyStore,
    faults: faultStore,
    penaltyDebts: penaltyDebtStore,
    rewards: rewardStore,
    contracts: contractStore,
    cycleContracts: cycleContractStore,
    publish: (event) => {
      if (event.type.startsWith("ask.")) seededAsks.push(event);
    },
  });
  seedDemoRoutineFacts({
    wake: scheduleStores.wake,
    sleep: sleepStore,
    userId: DEMO_USER_ID,
    now: now(),
  });
  await seedDemoWantDeductionOrder({
    settings: store,
    budget: budgetStore,
    userId: DEMO_USER_ID,
    now: now(),
  });
}
// Google connected with a recent sync, Apple not: what the Schedule chips show on the canvas.
const syncLinks = new InMemoryLinkStore();
const appleCredentials = new InMemoryAppleCredentialStore(config.sessionSecret);
// Set once the services listen; syncs before that have nowhere to publish to.
const notifyAt: { url?: string } = {};
const publishToNotify = createActionItemPublisher(() => notifyAt.url!);
const chosenProviders = new InMemoryChosenProviders();
// The demo schedule and the user's settings are read from the mounted services, per request.
const calendar = createDemoCalendar({
  links: syncLinks,
  chosenStore: chosenProviders,
  apple: appleCredentials,
  googleAccount: demoGoogleAccount(process.env),
  encryptionKey: config.sessionSecret,
  services: {
    identityUrl: () => runner.urls.identity,
    scheduleUrl: () => runner.urls.schedule,
  },
  publishActionItems: async (userId, items) => {
    if (notifyAt.url) await publishToNotify(userId, items);
  },
});
if (demoLogin) await seedDemoSheetsLink({ links: syncLinks, userId: DEMO_USER_ID });
const nats = process.env.DEV_RUNNER_NO_NATS
  ? undefined
  : await connectNats(config.natsUrl, "dev-runner");
// The made-up bank and its DKIM key; does nothing unless DEMO_LOGIN=1 (#958).
const demoBank = await createDemoBankMail({
  env: process.env,
  ingestUrl: () => runner.urls.ingest,
  budgetUrl: () => runner.urls.budget,
});
const notifyClock = createDemoNotifyClock(now);
// ai keeps the real clock unless a simulated time is set; pinned while the demo key is saved.
const aiClock = createDemoNotifyClock(demoNow ? now : () => new Date());
// The stand-in bots and push of the demo; does nothing unless DEMO_LOGIN=1.
const demoFakes = await startDemoFakes({
  env: process.env,
  notifyUrl: () => runner.urls.notify,
  now: notifyClock.now,
  ...(ephemeralPorts ? { port: 0 } : {}),
  deliverTestReceipt:
    demoBank &&
    (async (email) => {
      const userId = email ? (await store.findUserByEmail(email))?.id : DEMO_BANK_MAIL_USER_ID;
      return userId ? demoBank.deliverTestReceipts(userId) : 0;
    }),
  deliverTransfer:
    demoBank &&
    (async (email, transfer) => {
      const userId = (await store.findUserByEmail(email))?.id;
      if (userId) await demoBank.deliverTransfer(userId, transfer);
      return userId !== undefined;
    }),
});
const demoInbox = new InMemoryInbox();
const demoMemories = new InMemoryMemoryStore();
const monitoringSessions = createMonitoringSessionStore();
const runner: Runner = await startAll(config, {
  deps: { nats },
  ephemeralPorts,
  // A running simulated clock is monitor's too; with a pinned one it stays on the real clock.
  monitor: {
    state: { sessions: monitoringSessions },
    ...(demoClock.mode === "shifted" ? { now } : {}),
  },
  identity: { store },
  budget: { store: budgetStore, weeklyMenuStore: menuStore, ...(demoNow ? { now } : {}) },
  schedule: {
    planStore,
    sessionStore: scheduleStores.sessions,
    wakeStore: scheduleStores.wake,
    routineStore: scheduleStores.routines,
    // The ticking jobs blame only a window they saw open at `commit`. The epoch leaves no day out:
    // unlike in a deployment, a restart drops the routines together with the check-ins.
    checkinsHeldSince: new Date(0),
    sleepStore,
    ledgerStore: scheduleStores.ledger,
    timetableRows: scheduleStores.timetableRows,
    ...(demoNow ? { now } : {}),
  },
  rules: {
    penaltyStore,
    weeklyPenaltyStore,
    faultStore,
    penaltyDebtStore,
    rewardStore,
    contractStore,
    cycleContractStore,
    ...(demoNow ? { now } : {}),
    // As in the deployed rules service: the user's settings come from identity and the payment
    // code, want list and penalty account from budget. Both URLs are read per request.
    ...createUserSettingsReaders({ identityUrl: () => runner.urls.identity }),
    ...(demoLogin
      ? {
          readRewardSettings: withDemoRewardCategory(
            createUserSettingsReaders({ identityUrl: () => runner.urls.identity })
              .readRewardSettings,
            async (userId) =>
              (await budgetStore.find(userId))?.categories.find((c) => c.shortCode === "GT")?.id ??
              null,
          ),
        }
      : {}),
    ...createBudgetReaders({ budgetUrl: () => runner.urls.budget }),
  },
  ingest: { store: receiptStore, bankMail: bankMailStore, ...demoBank?.ingest },
  sync: { links: syncLinks, coordinator: calendar, chosenProviders, apple: appleCredentials, now },
  ai: { ...aiDemoOptions(process.env, demoMemories), now: aiClock.now },
  notify: {
    ...demoFakes?.notify,
    inbox: demoInbox,
    now: notifyClock.now,
    // The demo's To do list is seeded to match the design; elsewhere it is collected.
    collectActionItems: !demoLogin,
  },
});
// The seeded budget question is stamped 08:05, when the bot asked, not with the start time.
for (const event of seededAsks) {
  await notifyClock.at(
    localTimeToday(now(), DEMO_QUESTION_TIME.hour, DEMO_QUESTION_TIME.minute),
    () => runner.publish(narrowDemoQuestion(event)),
  );
}
// The timers of schedule's main.ts, on the demo's clock: session ends, routine reminders and
// misses, day end, week boundary and the rest (MW-667).
const stopScheduledJobs = startScheduledJobs(runner.scheduleJobs, now);
// Before the late-start check ticks: the demo user counts as on time for today's focus block.
if (demoLogin) {
  await seedDemoFocusStarts({
    sessions: monitoringSessions,
    scheduleUrl: runner.urls.schedule,
    userId: DEMO_USER_ID,
    now: now(),
  });
}
// As in monitor's main.ts; monitor runs on the real clock here unless the simulated one runs.
const monitorJobs = startMonitorJobs(runner.monitorJobs, {
  now: demoClock.mode === "shifted" ? now : () => new Date(),
  log: {
    warn: (details, msg) => console.warn(JSON.stringify({ msg, ...details })),
    error: (details, msg) =>
      console.error(JSON.stringify({ msg, error: String((details as { err?: unknown }).err) })),
  },
});
// As in budget's main.ts. Without Redis it only logs and waits; DEV_RUNNER_NO_REDIS turns it off.
const unknownDeadlines = process.env.DEV_RUNNER_NO_REDIS
  ? undefined
  : startUnknownDeadlineScheduler({
      redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
      keyPrefix: config.natsSubjectPrefix,
      run: runner.runUnknownDeadlineJob,
      now,
      log: {
        error: (details, msg) =>
          console.error(JSON.stringify({ msg, error: String((details as { err?: unknown }).err) })),
      },
    });
// As the tick in budget's main.ts: owed events and deferred week closes are retried first, then
// a cycle whose end has passed is closed (spec 10 sections 3 and 8).
let cycleCloseTimer: ReturnType<typeof setInterval> | undefined;
mountBudgetTick(
  runner,
  {
    now,
    scheduleEvery: (intervalMs, job) => {
      cycleCloseTimer = setInterval(() => void job(), intervalMs);
      return 0;
    },
  },
  60_000,
  (err) => console.error(JSON.stringify({ msg: "cycle close failed", error: String(err) })),
);
// As the summary timer of ai's deployed app.
const summaryJob = startSummaryJob(() => runner.runSummaryJob(), {
  intervalMs: loadSummaryJobConfig().intervalMs,
  warn: (fields, message) => console.warn(JSON.stringify({ msg: message, ...fields })),
});
// As the digest timer of notify's main.ts; notify reads its own (demo) clock.
let noticeTimer: ReturnType<typeof setInterval> | undefined;
mountNoticeTick(
  runner,
  {
    scheduleEvery: (intervalMs, job) => {
      noticeTimer = setInterval(() => void job(), intervalMs);
      return 0;
    },
  },
  60_000,
  (err) => console.error(JSON.stringify({ msg: "notice retries failed", error: String(err) })),
);
if (demoLogin) {
  // The gap of the balance check lives in the budget service, so it is submitted once it runs.
  const record = await budgetStore.find(DEMO_USER_ID);
  if (record) {
    await submitDemoBalanceSnapshots({
      budgetUrl: runner.urls.budget,
      userId: DEMO_USER_ID,
      record,
      now: now(),
    });
  }
  await seedDemoRoutineCards({
    scheduleUrl: runner.urls.schedule,
    identityUrl: runner.urls.identity,
    userId: DEMO_USER_ID,
    locale: config.uiLanguage,
  });
  // Needs the timetable and the settings, so it runs once the services listen. It publishes
  // nothing yet: the demo action items below carry their own opening times.
  await seedDemoCalendar({
    links: syncLinks,
    coordinator: calendar,
    userId: DEMO_USER_ID,
    now: now(),
  });
  notifyAt.url = runner.urls.notify;
  await seedDemoActionItems({ runner, calendar, userId: DEMO_USER_ID, now: now() });
  await seedDemoMemories({
    store: demoMemories,
    userId: DEMO_USER_ID,
    now: now(),
    locale: config.uiLanguage,
  });
  await seedDemoInbox({
    inbox: demoInbox,
    userId: DEMO_USER_ID,
    now: now(),
    locale: config.uiLanguage,
    lateTask: await readLateTaskName(runner.urls.notify, DEMO_USER_ID),
  });
  await publishConnectionsSetup(runner, now());
}
notifyAt.url = runner.urls.notify;
if (demoFakes && demoBank) {
  await seedDemoSetupServices({ runner, fakesUrl: demoFakes.url, bank: demoBank, now: now() });
  await seedDemoMainConnections({ runner, fakes: demoFakes, aiClock, now: now() });
}
console.log(
  JSON.stringify({
    msg: "dev-runner started",
    urls: runner.urls,
    demoLogin: demoLogin?.url,
    demoBots: demoFakes?.url,
  }),
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(cycleCloseTimer);
    clearInterval(noticeTimer);
    stopScheduledJobs();
    summaryJob.stop();
    monitorJobs.stop();
    void Promise.resolve(unknownDeadlines?.stop())
      .then(() => Promise.all([runner.stop(), demoLogin?.stop(), demoFakes?.stop()]))
      .then(() => nats?.drain());
  });
}
