import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { DiscordFake, type RouteContext, sendJson } from "@my-wife/test-kit";

export const APPLICATION_ID = "900100200300";

/** Raw 32-byte Ed25519 public key as lower-case hex, the format Discord shows in the portal. */
function publicKeyHex(key: KeyObject): string {
  const der = key.export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32).toString("hex");
}

export interface SignedRequest {
  headers: Record<string, string>;
  payload: string;
}

/**
 * The shared Discord fake plus what Discord adds to a per-user bot: an application whose id is the
 * bot user id, the command registration call, and signed interactions posted to a webhook.
 */
export class InteractionDiscordFake extends DiscordFake {
  readonly publicKey: string;
  private readonly privateKey: KeyObject;
  commandRegistrations: Array<{
    path: string;
    commands: Array<{ name: string; options?: unknown }>;
  }> = [];

  constructor(opts: ConstructorParameters<typeof DiscordFake>[0] = {}) {
    super(opts);
    const pair = generateKeyPairSync("ed25519");
    this.privateKey = pair.privateKey;
    this.publicKey = publicKeyHex(pair.publicKey);
  }

  protected override async handle(ctx: RouteContext): Promise<void> {
    const path = ctx.url.pathname.replace(/^\/api\/v\d+/, "");
    if (ctx.req.headers.authorization === `Bot ${this.token}`) {
      if (path === "/applications/@me") {
        return sendJson(ctx.res, 200, { id: APPLICATION_ID, verify_key: this.publicKey });
      }
      if (ctx.req.method === "PUT" && path === `/applications/${APPLICATION_ID}/commands`) {
        this.commandRegistrations.push({ path, commands: ctx.body });
        return sendJson(ctx.res, 200, ctx.body);
      }
    }
    return super.handle(ctx);
  }

  /** Signs a body the way Discord does: Ed25519 over timestamp + body. */
  signed(body: unknown, opts: { timestamp?: string; key?: KeyObject } = {}): SignedRequest {
    const payload = JSON.stringify(body);
    const timestamp = opts.timestamp ?? String(Math.floor(this.clock.now().getTime() / 1000));
    const signature = sign(null, Buffer.from(timestamp + payload), opts.key ?? this.privateKey);
    return {
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": signature.toString("hex"),
        "x-signature-timestamp": timestamp,
      },
      payload,
    };
  }

  /** Another keypair, to prove a signature made with a different key is refused. */
  static strangerKey(): KeyObject {
    return generateKeyPairSync("ed25519").privateKey;
  }
}

const base = (type: number, channelId: string, userId: string) => ({
  id: "1100",
  application_id: APPLICATION_ID,
  type,
  token: "interaction-token",
  channel_id: channelId,
  member: { user: { id: userId } },
});

export const ping = () => ({ id: "1", application_id: APPLICATION_ID, type: 1 });

export function slashCommand(
  name: string,
  opts: {
    channelId?: string;
    userId?: string;
    options?: Array<{ name: string; type: number; value: string }>;
    attachments?: Record<string, { url: string; content_type?: string }>;
  } = {},
) {
  return {
    ...base(2, opts.channelId ?? "555", opts.userId ?? "d-user"),
    data: {
      id: "c1",
      name,
      type: 1,
      options: opts.options ?? [],
      resolved: opts.attachments ? { attachments: opts.attachments } : undefined,
    },
  };
}

export function buttonTap(customId: string, opts: { channelId?: string; userId?: string } = {}) {
  return {
    ...base(3, opts.channelId ?? "555", opts.userId ?? "d-user"),
    message: { id: "m9" },
    data: { custom_id: customId, component_type: 2 },
  };
}
