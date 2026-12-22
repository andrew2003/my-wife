/**
 * What the model and channel cards of Settings show for the main demo user (B-134): a made-up key
 * tested at 09:12 with its model list, and a linked stand-in Telegram bot. It goes through the
 * services' own routes. Demo only.
 */
import type { DemoFakes } from "./demo-fakes";
import { localTimeToday, type createDemoNotifyClock } from "./demo-inbox";
import { send } from "./demo-setup";
import { DEMO_USER_ID } from "./demo-state";
import {
  DEMO_MAIN_LLM_API_KEY,
  DEMO_TELEGRAM_BOT_TOKEN,
  DEMO_TELEGRAM_BOT_USERNAME,
} from "./demo-values";
import type { Runner } from "./runner";

/** Local time of the last test call and list fetch on the Settings artboard. */
const KEY_TESTED_AT = { hour: 9, minute: 12 } as const;

export async function seedDemoMainConnections(opts: {
  runner: Runner;
  /** The stand-in bots. */
  fakes: DemoFakes;
  /** The clock of the ai service, pinned while the key is saved. */
  aiClock: ReturnType<typeof createDemoNotifyClock>;
  now: Date;
}): Promise<void> {
  const { runner, fakes, aiClock, now } = opts;
  const user = { "x-user-id": DEMO_USER_ID };

  await aiClock.at(localTimeToday(now, KEY_TESTED_AT.hour, KEY_TESTED_AT.minute), () =>
    send(`${runner.urls.ai}/keys`, user, { apiKey: DEMO_MAIN_LLM_API_KEY }),
  );

  const bot = `${runner.urls.notify}/channels/telegram`;
  await send(bot, user, {
    botToken: DEMO_TELEGRAM_BOT_TOKEN,
    botUsername: DEMO_TELEGRAM_BOT_USERNAME,
  });
  const started = await send<{ replies: string[] }>(
    `${fakes.url}/telegram/start`,
    {},
    undefined,
    "GET",
  );
  const code = /\b\d{6}\b/.exec(started.replies.at(-1) ?? "")?.[0];
  await send(`${bot}/confirm`, user, { code });
  // The stand-in holds one webhook: leave it free for setup step 3 and use by hand.
  fakes.resetTelegram();
}
