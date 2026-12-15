import { TelegramFake, sendJson, type RouteContext } from "@my-wife/test-kit";

/** The shared Telegram fake plus `setWebhook`, which records the registered URL. */
export class WebhookTelegramFake extends TelegramFake {
  webhookUrl: string | null = null;
  webhookSecretToken: string | null = null;

  protected override async handle(ctx: RouteContext): Promise<void> {
    const m = ctx.url.pathname.match(/^\/bot([^/]+)\/setWebhook$/);
    if (m && m[1] === this.token) {
      this.webhookUrl = String(ctx.body?.url ?? "");
      this.webhookSecretToken = ctx.body?.secret_token ?? null;
      return sendJson(ctx.res, 200, { ok: true, result: true });
    }
    return super.handle(ctx);
  }
}
