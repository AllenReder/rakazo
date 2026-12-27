import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { registeredDeploymentMessagingCodecs } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { RpcOutput, RpcPath } from "@rakazo/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { discardBotIntroRun } from "../../discard-bot-intro.js";
import { sessionCookieHeader } from "../../index.js";
import { asSystem } from "../../system-db.js";

type Handles = Awaited<ReturnType<typeof createApp>>;
export const identity = 651231;
export const owner = 32111;
export const other = 37111;

export const user = (id: number) => ({ id, is_bot: false, first_name: "Reader" });
export const dm = (text: string, id: number, from = owner) => ({
  message_id: id,
  chat: { type: "private", id: from },
  from: user(from),
  date: Math.floor(Date.now() / 1000),
  text,
  ...(text.startsWith("/")
    ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] }
    : {}),
});

export const room = { id: -1_000_000_000_210, type: "supergroup", title: "Team" };
export const wait = { timeout: 10_000, interval: 50 };
export const tokenFor = (id: number) => `${id}:${"fake".repeat(9)}`;
export class FakeTelegram {
  constructor(
    readonly bot = identity,
    readonly username = "TestAssistantBot",
  ) {}
  count = 3;
  publicChat = false;
  admin = identity;
  webhook = "";
  menuUnavailable = false;
  readonly files = new Map<string, Buffer>();
  readonly uploads: { method: string; name: string; bytes: Buffer; chatId: string }[] = [];
  downloads = 0;
  deliveryOutage = false;
  rejectDraft = false;
  richFailures: number[] = [];
  failedDeliveries = 0;
  readonly updates: { update_id: number; [name: string]: unknown }[] = [];
  readonly requests: {
    method: string;
    text: string;
    chat_id: string;
    message_id: number;
    disable_notification?: boolean;
    rich_message?: { markdown: string };
    draft_id?: number;
    can_stop?: boolean;
    menu_button?: { type: string; web_app?: { url: string } };
    reply_parameters?: { message_id: number };
    reply_markup?: {
      force_reply?: boolean;
      keyboard?: { request_chat?: { request_id: number } }[][];
      remove_keyboard?: boolean;
      inline_keyboard: {
        callback_data?: string;
        text: string;
        url?: string;
        web_app?: { url: string };
      }[][];
    };
  }[] = [];
  receiving = 0;
  peakReceivers = 0;
  wake?: () => void;
  add(event: Record<string, unknown>) {
    this.updates.push({ ...event, update_id: this.updates.length + 1 });
    this.wake?.();
  }
  fetch: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!;
    const form = init?.body instanceof FormData ? init.body : undefined;
    const args = form ? Object.fromEntries(form.entries()) : JSON.parse(String(init?.body ?? "{}"));
    const send = (result: unknown) => Response.json({ ok: true, result });
    if (String(url).includes("/file/bot")) {
      this.downloads++;
      const file = this.files.get(method);
      return file ? new Response(Uint8Array.from(file)) : new Response(null, { status: 404 });
    }
    if (method === "getFile")
      return send({
        file_path: `documents/${args.file_id}`,
        file_size: this.files.get(args.file_id)?.length,
      });
    if (method === "sendRichMessage" && this.richFailures.length) {
      const status = this.richFailures.shift()!;
      return Response.json(
        { ok: false, error_code: status, description: "Cannot send rich message" },
        { status },
      );
    }
    if (method === "sendMessage" && this.deliveryOutage) {
      this.failedDeliveries++;
      throw new Error("offline");
    }
    if (form) {
      const file = form.get(
        method === "setMyProfilePhoto" ? "portrait" : method.slice(4).toLowerCase(),
      );
      if (file instanceof File)
        this.uploads.push({
          method,
          name: file.name,
          bytes: Buffer.from(await file.arrayBuffer()),
          chatId: args.chat_id,
        });
    }
    if (method === "sendMessageDraft" && this.rejectDraft)
      return Response.json(
        { ok: false, error_code: 400, description: "Unsupported draft" },
        { status: 400 },
      );
    if (method === "getMe")
      return send({
        id: this.bot,
        username: this.username,
        first_name: "Assistant",
        is_bot: true,
      });
    if (method === "getWebhookInfo") return send({ url: this.webhook });
    if (method === "getChatMenuButton") {
      const menu = this.requests.findLast(
        (r) => r.method === "setChatMenuButton" && r.chat_id === args.chat_id,
      );
      return send(this.menuUnavailable ? { type: "commands" } : menu?.menu_button);
    }
    if (method === "getChat")
      return send({ ...room, ...(this.publicChat ? { username: "ExampleGroup" } : {}) });
    if (method === "getChatMemberCount") return send(this.count);
    if (method === "getChatMember")
      return send({
        status:
          args.user_id === owner
            ? "creator"
            : args.user_id === this.admin
              ? "administrator"
              : "member",
        user: { ...user(args.user_id), is_bot: args.user_id !== owner },
      });
    if (method === "getUpdates") {
      const read = () => this.updates.filter((u) => u.update_id >= args.offset);
      if (!read().length && args.timeout) {
        this.receiving++;
        this.peakReceivers = Math.max(this.peakReceivers, this.receiving);
        try {
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(init?.signal?.reason);
            this.wake = () => {
              init?.signal?.removeEventListener("abort", abort);
              resolve();
            };
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener("abort", abort, { once: true });
          });
        } finally {
          this.receiving--;
        }
      }
      return send(read());
    }
    const message_id =
      args.message_id ?? this.requests.length + (this.bot === identity ? 100 : 500);
    this.requests.push({ ...args, method, message_id });
    return send(
      form ||
        method === "sendMessage" ||
        method === "sendRichMessage" ||
        method === "editMessageText"
        ? { message_id }
        : true,
    );
  };
}

export function telegramFixture() {
  let telegram: FakeTelegram;
  let second: FakeTelegram;
  beforeEach(() => {
    telegram = new FakeTelegram();
    second = new FakeTelegram(identity + 1, "SecondAssistantBot");
  });
  const signing = generateKeyPairSync("ed25519");
  const origin = "https://mini.example.test";
  let app: Handles;
  let dataDir: string;
  let cookie: string;
  let botId: string;
  const post = async (method: string, body: unknown) =>
    app.app.request(`/rpc/${method}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ json: body }),
    });
  async function rpc<T extends RpcPath>(method: T, body: unknown = {}): Promise<RpcOutput<T>> {
    const response = await post(method, body);
    if (!response.ok)
      throw new Error(`${method} returned ${response.status}: ${await response.text()}`);
    return ((await response.json()) as { json: RpcOutput<T> }).json;
  }
  async function start(deploymentBot?: number) {
    app = await (await import("@rakazo/api/app")).createApp({
      databaseUrl: process.env.DATABASE_URL!,
      webOrigin: origin,
      authUrl: origin,
      extraAuthOrigins: ["http://127.0.0.1:5173"],
      agentRuntime: "scripted",
      sandboxProvider: "fake",
      phoneCallsEnabled: true,
      deploymentLabs: ["calendar"],
      navLinks: [{ id: "manual", label: "Local docs", path: "/guide/", trusted: false }],
      wakeupDriver: "memory",
      dataDir,
      telegramFetch: (url, opts) =>
        (String(url).includes(`bot${identity + 1}:`) ? second : telegram).fetch(url, opts),
      telegramLaunchKey: signing.publicKey,
      ...(deploymentBot
        ? { telegramBotToken: tokenFor(deploymentBot), telegramWebhookSecret: "local-test" }
        : {}),
      deploymentCodecs: registeredDeploymentMessagingCodecs().filter(
        (c) => c.provider === "telegram",
      ),
    });
  }
  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "personal-telegram-"));
    await start();
    const response = await app.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Owner",
        email: "telegram-owner@example.test",
        password: "test-password-123",
      }),
    });
    expect(response.status).toBeLessThan(400);
    cookie = sessionCookieHeader(response);
    const bot = await rpc("bots/create", {
      name: "Desk",
      instructions: "",
      description: "",
      notifyOnFinish: true,
    });
    botId = bot.id;
    await discardBotIntroRun(app, cookie, botId);
  });
  afterAll(async () => {
    await app?.stop();
    if (dataDir) rmSync(dataDir, { force: true, recursive: true });
  });

  async function requestPairing(
    botId: string,
    transport: FakeTelegram,
    from = owner,
    replaceId?: string,
  ) {
    const pair = await rpc("telegramClient/connect", {
      botId,
      ...(replaceId ? { replaceId } : { token: tokenFor(transport.bot) }),
      language: "en",
    });
    const code = new URL(pair.link).searchParams.get("start");
    transport.add({ message: dm(`/start ${code}`, transport.updates.length + 1, from) });
    const confirm = await vi.waitFor(async () => {
      const status = await rpc("telegramClient/get", { botId });
      expect(status?.candidate?.code).toBeTruthy();
      return {
        botId,
        clientId: pair.client.id,
        action: { kind: "approve", code: status?.candidate?.code },
      };
    }, wait);
    return confirm;
  }

  afterEach(async () => {
    const links = await asSystem(app.prisma).telegramClient.findMany({
      select: { id: true, botId: true },
    });
    for (const link of links)
      await rpc("telegramClient/update", {
        botId: link.botId,
        clientId: link.id,
        action: { kind: "disconnect" },
      });
  });
  return {
    get app() {
      return app;
    },
    get botId() {
      return botId;
    },
    get cookie() {
      return cookie;
    },
    get telegram() {
      return telegram;
    },
    get second() {
      return second;
    },
    rpc,
    post,
    requestPairing,
    signing,
    origin,
    async startReplica() {
      const previous = app;
      await start();
      return previous;
    },
    async restart(deploymentBot?: number) {
      await app.stop();
      await start(deploymentBot);
    },
  };
}
