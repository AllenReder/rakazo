import { sign } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";
import type { FakeTelegram } from "./telegram/fixture.js";
import {
  dm,
  identity,
  other,
  owner,
  room,
  telegramFixture,
  tokenFor,
  user,
  wait,
} from "./telegram/fixture.js";

describe.skipIf(!process.env.VERIFY_DATABASE)("personal Telegram client", () => {
  const fixture = telegramFixture();
  const { rpc, post, requestPairing, signing, origin } = fixture;
  const launch = (id = owner, age = 0, bot = identity) => {
    const auth_date = String(Math.floor(Date.now() / 1000) - age);
    const person = JSON.stringify({ ...user(id), first_name: "读者 + A" });
    const query_id = "sample";
    const bytes = Buffer.from(
      `${bot}:WebAppData\nauth_date=${auth_date}\nquery_id=${query_id}\nuser=${person}`,
    );
    const signature = sign(null, bytes, signing.privateKey).toString("base64url");
    return new URLSearchParams({
      user: person,
      signature,
      auth_date,
      query_id,
      hash: "unused",
    }).toString();
  };
  let telegram: FakeTelegram;
  let second: FakeTelegram;
  let app: typeof fixture.app;
  let cookie: string;
  let botId: string;
  beforeEach(() => {
    ({ telegram, second, app, cookie, botId } = fixture);
  });
  it("requires confirmation, mirrors without echoes and ignores unpaired senders, duplicate updates and stale controls", async () => {
    const key = tokenFor(identity);
    const pair = await rpc("telegramClient/connect", { botId, token: key, language: "en" });
    expect(JSON.stringify(pair)).not.toContain(key);
    const db = asSystem(app.prisma);
    const stored = await db.telegramClient.findUniqueOrThrow({ where: { botId } });
    expect(stored.ciphertext).not.toContain(key);
    const code = new URL(pair.link).searchParams.get("start");
    expect(stored.pairDigest).not.toBe(code);
    const status = () => rpc("telegramClient/get", { botId });
    telegram.add({ message: dm("/start wrong", 1, other) });
    telegram.add({ message: dm(`/start ${code}`, 2) });
    telegram.add({ message: dm("before confirmation", 3) });
    const candidate = await vi.waitFor(async () => {
      const s = await status();
      expect(s?.ownerName).toBeNull();
      expect(s?.candidate?.code).toBeTruthy();
      return s!.candidate!;
    }, wait);
    const approve = {
      botId,
      clientId: stored.id,
      action: { kind: "approve", code: candidate.code },
    };
    await rpc("telegramClient/update", approve);
    expect((await post("telegramClient/update", approve)).status).toBe(409);
    await vi.waitFor(
      () => expect(telegram.requests.some((r) => r.method === "setMyCommands")).toBe(true),
      wait,
    );
    const incoming = dm("hello from telegram", 5);
    telegram.add({ message: dm("unpaired sender", 4, other) });
    telegram.add({ message: incoming });
    telegram.add({ message: incoming });
    const thread = () => rpc("threads/get", { botId });
    const snapshot = await vi.waitFor(async () => {
      const view = await thread();
      expect(
        view.messages.some(
          (m) =>
            m.role === "user" &&
            m.blocks.some((b) => b.kind === "text" && b.text === incoming.text),
        ),
      ).toBe(true);
      return view;
    }, wait);
    const users = snapshot.messages.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    await vi.waitFor(
      () =>
        expect(
          telegram.requests.some(
            (r) =>
              r.method === "sendMessage" &&
              r.text?.includes(incoming.text) &&
              r.text !== incoming.text,
          ),
        ).toBe(true),
      wait,
    );
    expect(
      telegram.requests.filter(
        (r) => r.method === "sendMessage" && r.text?.includes(incoming.text),
      ),
    ).toHaveLength(1);
    expect(telegram.requests.some((r) => r.text?.includes("unpaired sender"))).toBe(false);
    await rpc("threads/send", {
      botId,
      text: "hello from browser",
      clientNonce: "browser-from-desktop",
    });
    const copy = await vi.waitFor(() => {
      const match = telegram.requests.find(
        (r) =>
          r.method === "sendMessage" &&
          r.text?.includes("hello from browser") &&
          r.disable_notification,
      );
      expect(match).toBeDefined();
      return match!;
    }, wait);
    telegram.add({
      message: {
        ...dm("follow up", 6),
        reply_to_message: { ...dm("hello from browser", copy.message_id) },
      },
    });
    await vi.waitFor(async () => {
      const view = await thread();
      const authored = view.messages.filter((m) => m.role === "user");
      expect(authored).toHaveLength(3);
      expect(authored.at(-1)?.replyToMessageId).toBe(authored[1]?.id);
    }, wait);
    const old = telegram.requests.find((r) => r.reply_markup?.inline_keyboard.length);
    expect(old).toBeDefined();
    telegram.add({
      callback_query: {
        id: "stranger",
        from: user(other),
        data: old!.reply_markup!.inline_keyboard.flat().find((b) => b.callback_data)!.callback_data,
        message: dm("menu", old!.message_id),
      },
    });
    await vi.waitFor(
      async () =>
        expect((await db.telegramClient.findUniqueOrThrow({ where: { botId } })).offset).toBe(
          telegram.updates.length + 1,
        ),
      wait,
    );
    expect(telegram.requests.some((r) => r.method === "answerCallbackQuery")).toBe(false);
    await rpc("telegramClient/update", {
      botId,
      clientId: stored.id,
      action: { kind: "disconnect" },
    });
    expect(await status()).toBeNull();
    expect(await db.telegramAction.count({ where: { clientId: stored.id } })).toBe(0);
    expect(await db.telegramRoute.count({ where: { clientId: stored.id } })).toBe(0);
  });

  it("only exchanges a fresh signed launch from the paired account once and revokes its session on unlink", async () => {
    const db = asSystem(app.prisma);
    const bot = await db.bot.findUniqueOrThrow({ where: { id: botId } });
    const link = await db.telegramClient.create({
      data: {
        userId: bot.userId,
        botId,
        telegramBotId: String(identity),
        username: "TestAssistantBot",
        ciphertext: "unused",
        ownerId: String(owner),
      },
    });
    const exchange = (initData: string, source = origin) =>
      app.app.request("/api/auth/telegram/launch", {
        method: "POST",
        headers: { origin: source, "content-type": "application/json" },
        body: JSON.stringify({ clientId: link.id, initData }),
      });
    const data = launch();
    const read = (cookie: string) =>
      app.app.request("/rpc/threads/get", {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ json: { botId } }),
      });
    for (const bad of [
      launch(other),
      launch(owner, 310),
      launch(owner, -120),
      launch(owner, 0, identity + 1),
      `${data}&user=x`,
      data.replace("sample", "changed"),
    ]) {
      expect((await exchange(bad)).status).toBe(401);
    }
    expect((await exchange(data, "https://other.example.test")).status).toBeGreaterThanOrEqual(400);
    const attempts = await Promise.all([exchange(data), exchange(data)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 401]);
    const accepted = attempts.find((r) => r.ok)!;
    expect(await accepted.json()).toEqual({ botId, spaceId: bot.spaceId });
    const local = sessionCookieHeader(accepted);
    expect((await read(local)).status).toBe(200);
    const session = await db.session.findFirstOrThrow({ where: { telegramClientId: link.id } });
    const remaining = session.expiresAt.getTime() - Date.now();
    expect(remaining).toBeGreaterThan(3_500_000);
    expect(remaining).toBeLessThanOrEqual(3_600_000);
    const refreshed = await db.session.update({
      where: { id: session.id },
      data: { expiresAt: new Date(Date.now() + 86_400_000) },
    });
    expect(refreshed.expiresAt).toEqual(session.expiresAt);
    await rpc("telegramClient/update", {
      botId,
      clientId: link.id,
      action: { kind: "disconnect" },
    });
    expect((await read(local)).status).toBe(401);
    expect((await read(cookie)).status).toBe(200);
    expect((await exchange(launch())).status).toBe(401);
  });

  it("never takes over an external webhook or lets the deployment reuse a personal bot", async () => {
    const token = tokenFor(identity);
    const db = asSystem(app.prisma);
    telegram.webhook = "https://other.example.test/incoming";
    expect((await post("telegramClient/connect", { botId, token })).status).toBe(409);
    expect(await rpc("telegramClient/get", { botId })).toBeNull();
    telegram.webhook = "";
    const { client } = await rpc("telegramClient/connect", { botId, token });
    const linked = await db.telegramClient.findUniqueOrThrow({ where: { id: client.id } });
    await db.user.update({
      where: { id: linked.userId },
      data: { canManageMessaging: true, emailVerified: true },
    });
    const conflict = await post("messaging/deployment/save", {
      provider: "telegram",
      config: { botToken: token, webhookSecret: "local-placeholder" },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).not.toContain(token);
    await rpc("telegramClient/update", {
      botId,
      clientId: client.id,
      action: { kind: "disconnect" },
    });
  });

  it("accepts only the latest private group pick, verifies the actual roster and waits for a second confirmation", async () => {
    const buddy = await rpc("bots/create", {
      name: "Scout",
      instructions: "",
      description: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, buddy.id);
    const group = await rpc("groups/create", { name: "Maps", botIds: [botId, buddy.id] });
    await rpc("telegramClient/update", await requestPairing(botId, telegram));
    await rpc("telegramClient/update", await requestPairing(buddy.id, second));
    let seq = 150;
    const status = () => rpc("telegramClient/get", { botId });
    const received = () =>
      vi.waitFor(async () => {
        const link = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({
          where: { botId },
        });
        expect(link.offset).toBe(telegram.updates.length + 1);
      }, wait);
    const tap = (label: string) => {
      const card = telegram.requests.findLast((r) =>
        r.reply_markup?.inline_keyboard?.flat().some((b) => b.text === label),
      )!;
      const data = card
        .reply_markup!.inline_keyboard.flat()
        .find((b) => b.text === label)!.callback_data;
      telegram.add({
        callback_query: {
          id: `group-${seq++}`,
          from: user(owner),
          data,
          message: dm("groups", card.message_id),
        },
      });
    };
    const pick = async () => {
      const n = telegram.requests.length;
      tap("Choose existing group");
      await received();
      const prompt = telegram.requests.slice(n).find((r) => r.reply_markup?.keyboard);
      expect(prompt?.chat_id).toBe(String(owner));
      return prompt!.reply_markup!.keyboard![0]![0]!.request_chat!.request_id;
    };
    const share = async (request_id: number, from = owner) => {
      const n = telegram.requests.length;
      telegram.add({
        message: {
          ...dm("", seq++, from),
          text: undefined,
          chat_shared: { request_id, chat_id: room.id, title: "unverified" },
        },
      });
      await received();
      return telegram.requests.slice(n);
    };
    const review = (items: FakeTelegram["requests"]) =>
      items.find((r) => r.reply_markup?.inline_keyboard?.flat().some((b) => b.text === group.name));
    telegram.add({ message: dm("/groups", seq++) });
    await received();
    const cancelled = await pick();
    telegram.add({ message: dm("/cancel", seq++) });
    await received();
    expect(telegram.requests.at(-1)?.reply_markup?.remove_keyboard).toBe(true);
    expect(review(await share(cancelled))).toBeUndefined();
    const expired = await pick();
    const expiredCount = await asSystem(app.prisma).telegramAction.updateMany({
      where: { clientId: (await status())!.id, payload: { equals: { requestId: expired } } },
      data: { expiresAt: new Date(0) },
    });
    expect(expiredCount.count).toBe(1);
    expect(review(await share(expired))).toBeUndefined();
    const old = await pick();
    const current = await pick();
    expect(review(await share(old))).toBeUndefined();
    expect(review(await share(current, other))).toBeUndefined();
    telegram.publicChat = true;
    expect(review(await share(current))).toBeUndefined();
    telegram.publicChat = false;
    const accepted = await pick();
    const card = review(await share(accepted));
    expect(card?.text).toContain(room.title);
    expect(card?.text).not.toContain("unverified");
    expect(review(await share(accepted))).toBeUndefined();
    expect((await status())?.groups).toEqual([]);
    expect(telegram.requests.some((r) => r.chat_id === String(room.id))).toBe(false);
    tap(group.name);
    await received();
    expect((await status())?.groups).toEqual([{ id: group.id, name: group.name, paused: false }]);
  }, 30000);

  it("routes a private group once, preserves each sender and pauses before a changed roster receives anything", async () => {
    const companion = await rpc("bots/create", {
      name: "Buddy",
      instructions: "",
      description: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, companion.id);
    const group = await rpc("groups/create", { name: "Desk team", botIds: [botId, companion.id] });
    const primary = await requestPairing(botId, telegram);
    await rpc("telegramClient/update", primary);
    const bad = await requestPairing(companion.id, second, other);
    expect((await post("telegramClient/update", bad)).status).toBe(409);
    const partner = await requestPairing(companion.id, second, owner, bad.clientId);
    await rpc("telegramClient/update", partner);
    const groupStatus = async () => (await rpc("telegramClient/get", { botId }))?.groups;
    const say = (text: string, id: number) => ({ ...dm(text, id), chat: room });
    const bind = say("/bind@TestAssistantBot", 11);
    telegram.add({ message: bind });
    const prompt = await vi.waitFor(() => {
      const prompt = telegram.requests.find((r) =>
        r.reply_markup?.inline_keyboard.flat().some((b) => b.text === group.name),
      );
      expect(prompt?.chat_id).toBe(String(owner));
      return prompt!;
    }, wait);
    expect(telegram.requests.some((r) => r.chat_id === String(room.id))).toBe(false);
    const confirm = prompt
      .reply_markup!.inline_keyboard.flat()
      .find((b) => b.text === group.name)!.callback_data;
    telegram.add({
      callback_query: {
        id: "confirm-group",
        from: user(owner),
        data: confirm,
        message: dm("connect", prompt.message_id),
      },
    });
    await vi.waitFor(
      async () =>
        expect(await groupStatus()).toEqual([{ id: group.id, name: group.name, paused: false }]),
      wait,
    );
    const incoming = {
      ...say("@SecondAssistantBot group question", 12),
      entities: [{ type: "mention", offset: 0, length: "@SecondAssistantBot".length }],
    };
    telegram.add({ message: incoming });
    second.add({ message: incoming });
    const here = (t: FakeTelegram) =>
      t.requests.filter((r) => r.chat_id === String(room.id) && r.method === "sendMessage");
    const thread = () => rpc("threads/get", { groupId: group.id });
    const reply = await vi.waitFor(() => {
      const reply = here(second).find((r) => r.text?.includes("group question"));
      expect(reply).toBeDefined();
      return reply!;
    }, wait);
    const snapshot = await thread();
    expect(snapshot.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(snapshot.messages.filter((m) => m.role === "bot").map((m) => m.botId)).toEqual([
      companion.id,
    ]);
    expect(telegram.requests.some((r) => r.text?.includes("group question"))).toBe(false);
    expect(
      second.requests.some(
        (r) => r.chat_id === String(owner) && r.text?.includes("group question"),
      ),
    ).toBe(false);
    // The addressed bot can receive a directed command even if only the receiver is admin.
    second.add({ message: say("/status@SecondAssistantBot", 21) });
    const jump = await vi.waitFor(() => {
      const link = here(second)
        .flatMap((r) => r.reply_markup?.inline_keyboard.flat() ?? [])
        .find((b) => b.url);
      expect(link?.url).toBeDefined();
      return new URL(link!.url!);
    }, wait);
    const deepLink = jump.searchParams.get("start")!;
    expect(deepLink.length).toBeLessThanOrEqual(64);
    expect(deepLink).not.toContain(group.id);
    second.add({ message: dm(`/start ${deepLink}`, 22) });
    await vi.waitFor(() => {
      const links = second.requests
        .filter((r) => r.chat_id === String(owner))
        .flatMap((r) => r.reply_markup?.inline_keyboard.flat() ?? []);
      expect(
        links.some(
          (link) =>
            link.web_app &&
            new URL(link.web_app.url).searchParams.get("open") === `group:${group.id}`,
        ),
      ).toBe(true);
    }, wait);
    const followup = {
      ...say("group followup", 13),
      reply_to_message: {
        ...say("group reply", reply.message_id),
        from: { ...user(second.bot), is_bot: true },
      },
    };
    telegram.add({ message: followup });
    second.add({ message: followup });
    await vi.waitFor(
      () => expect(here(second).some((r) => r.text?.includes("group followup"))).toBe(true),
      wait,
    );
    const after = await thread();
    expect(after.messages.filter((m) => m.role === "user").at(-1)?.replyToMessageId).toBe(
      snapshot.messages.filter((m) => m.role === "bot")[0]?.id,
    );
    await rpc("threads/send", {
      groupId: group.id,
      clientNonce: "tg-group-browser",
      text: "team update",
      mentions: [{ kind: "bot", id: botId }],
    });
    await vi.waitFor(
      () => expect(here(telegram).filter((r) => r.text?.includes("team update"))).toHaveLength(2),
      wait,
    );
    expect(here(second).some((r) => r.text?.includes("team update"))).toBe(false);
    const from = telegram.requests.length;
    telegram.add({ message: say("/menu", 23) });
    second.add({ message: say("/menu", 23) });
    telegram.add({ message: dm("/groups", 24) });
    const groups = await vi.waitFor(() => {
      const card = telegram.requests
        .slice(from)
        .find(
          (r) =>
            r.chat_id === String(owner) &&
            r.reply_markup?.inline_keyboard.flat().some((b) => b.text === group.name),
        );
      expect(card).toBeDefined();
      return card!;
    }, wait);
    const roomMenu = telegram.requests
      .slice(from)
      .find((r) => r.chat_id === String(room.id) && r.reply_markup?.inline_keyboard.length);
    expect(roomMenu?.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data)).toBe(true);
    expect(roomMenu?.reply_markup?.inline_keyboard.flat().some((b) => b.web_app)).toBe(false);
    const pick = groups.reply_markup!.inline_keyboard.flat().find((b) => b.text === group.name)!;
    telegram.add({
      callback_query: {
        id: "open-bound-group",
        from: user(owner),
        data: pick.callback_data,
        message: dm("groups", groups.message_id),
      },
    });
    await vi.waitFor(() => {
      const keys = telegram.requests
        .findLast((r) => r.method === "editMessageText" && r.message_id === groups.message_id)
        ?.reply_markup?.inline_keyboard.flat();
      expect(keys?.some((b) => b.url?.startsWith("https://t.me/c/210/"))).toBe(true);
      expect(
        keys?.some(
          (b) =>
            b.web_app && new URL(b.web_app.url).searchParams.get("open") === `group:${group.id}`,
        ),
      ).toBe(true);
    }, wait);
    expect(telegram.requests.filter((r) => r.method === "setChatMenuButton")).toHaveLength(1);
    expect(
      (await thread()).messages.some((m) =>
        m.blocks.some((b) => b.kind === "text" && b.text === "/menu"),
      ),
    ).toBe(false);
    const routine = await rpc("routines/create", {
      botId,
      name: "Team digest",
      prompt: "work for 2 seconds",
      crons: ["0 8 * * *"],
      resultDelivery: { originalChat: false, groupIds: [group.id] },
    });
    // The owner sees the creation notice in the source chat, separate from running the task.
    await vi.waitFor(
      () =>
        expect(
          telegram.requests.some(
            (r) =>
              r.chat_id === String(owner) &&
              r.method === "sendMessage" &&
              r.text.includes(routine.name),
          ),
        ).toBe(true),
      wait,
    );
    const since = telegram.requests.length;
    const run = await rpc("routines/testRun", {
      routineId: routine.id,
      clientNonce: "digest-group-only",
    });
    const afterTrigger = () =>
      telegram.requests
        .slice(since)
        .filter((r) => r.method === "sendMessage" || r.method === "sendMessageDraft");
    await vi.waitFor(async () => {
      const { runs } = await rpc("routines/history", { routineId: routine.id });
      expect(runs.find((item) => item.id === run.runId)?.groupsPosted).toBe(1);
      expect(afterTrigger().some((r) => r.chat_id === String(room.id))).toBe(true);
    }, wait);
    expect(afterTrigger().map((r) => r.chat_id)).toEqual([String(room.id)]);
    telegram.count = 4;
    await rpc("threads/send", {
      groupId: group.id,
      clientNonce: "tg-protected",
      text: "after the change",
    });
    await vi.waitFor(async () => expect((await groupStatus())?.[0]?.paused).toBe(true), wait);
    expect(
      [...here(telegram), ...here(second)].some((r) => r.text?.includes("after the change")),
    ).toBe(false);
    telegram.count = 3;
    telegram.add({ message: say("ignore while paused", 14) });
    await vi.waitFor(async () => {
      const data = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({
        where: { botId },
      });
      expect(data.offset).toBe(telegram.updates.length + 1);
    }, wait);
    expect(JSON.stringify(await thread())).not.toContain("ignore while paused");
    for (const { botId, clientId } of [partner, primary]) {
      await rpc("telegramClient/update", { botId, clientId, action: { kind: "disconnect" } });
      if (botId === companion.id) expect(await groupStatus()).toEqual([]);
    }
  }, 40_000);

  it("only creates a matching group after a fresh private confirmation and stops when the receiver loses access", async () => {
    const partnerBot = await rpc("bots/create", {
      name: "Studio",
      instructions: "",
      description: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, partnerBot.id);
    const first = await requestPairing(botId, telegram);
    await rpc("telegramClient/update", first);
    const partner = await requestPairing(partnerBot.id, second);
    await rpc("telegramClient/update", partner);
    const pending = async (messageId: number) => {
      const start = telegram.requests.length;
      telegram.add({ message: { ...dm("/start@TestAssistantBot rakazo", messageId), chat: room } });
      return vi.waitFor(() => {
        const card = telegram.requests
          .slice(start)
          .find(
            (r) =>
              r.method === "sendMessage" &&
              r.text?.includes("Studio") &&
              r.reply_markup?.inline_keyboard.length,
          );
        expect(card?.chat_id).toBe(String(owner));
        return card!;
      }, wait);
    };
    const accept = async (prompt: Awaited<ReturnType<typeof pending>>, callbackId: string) => {
      const data = prompt.reply_markup!.inline_keyboard[0]![0]!.callback_data;
      telegram.add({
        callback_query: {
          id: callbackId,
          from: user(owner),
          data,
          message: dm("confirm", prompt.message_id),
        },
      });
      await vi.waitFor(async () => {
        const row = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({
          where: { botId },
        });
        expect(row.offset).toBe(telegram.updates.length + 1);
      }, wait);
    };
    const groups = async () =>
      (await rpc("groups/list")).filter((g) => g.members.some((m) => m.botId === partnerBot.id));
    const stale = await pending(56);
    telegram.publicChat = true;
    await accept(stale, "public-now");
    telegram.publicChat = false;
    await accept(stale, "stale-retry");
    expect(await groups()).toHaveLength(0);
    const next = await pending(57);
    await accept(stale, "old-after-reopen");
    expect(await groups()).toHaveLength(0);
    await accept(next, "verified");
    const added = await groups();
    expect(added).toHaveLength(1);
    expect(added[0]?.name).toBe(room.title);
    expect(added[0]?.members.map((m) => m.botId).sort()).toEqual([botId, partnerBot.id].sort());
    await accept(next, "double-click");
    expect(await groups()).toHaveLength(1);
    const groupId = added[0]!.id;
    const old = await asSystem(app.prisma).telegramRoute.findUniqueOrThrow({ where: { groupId } });
    telegram.admin = identity + 1;
    telegram.add({ my_chat_member: { chat: room } });
    await vi.waitFor(
      async () =>
        expect((await rpc("telegramClient/get", { botId }))?.groups[0]?.paused).toBe(true),
      wait,
    );
    telegram.admin = identity;
    await accept(await pending(58), "resume");
    const fresh = await asSystem(app.prisma).telegramRoute.findUniqueOrThrow({
      where: { groupId },
    });
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.paused).toBe(false);
    expect(
      (
        await post("telegramClient/update", {
          botId,
          clientId: first.clientId,
          action: { kind: "unlinkGroup", groupId, routeId: old.id },
        })
      ).status,
    ).toBe(409);
    expect((await rpc("telegramClient/get", { botId }))?.groups[0]?.paused).toBe(false);
    for (const { botId, clientId } of [partner, first])
      await rpc("telegramClient/update", { botId, clientId, action: { kind: "disconnect" } });
  }, 40_000);

  it("updates answered cards, honors the browser's answer, and keeps protected input out of chat", async () => {
    const pair = await requestPairing(botId, telegram);
    await rpc("telegramClient/update", pair);
    const thread = () => rpc("threads/get", { botId });
    let id = 900;
    const waitForPrompt = async (text: string) => {
      const start = telegram.requests.length;
      const sent = await rpc("threads/send", { botId, text, clientNonce: `card-${id++}` });
      const request = await vi.waitFor(async () => {
        const view = await thread();
        const request = view.messages.find(
          (m) =>
            m.runId === sent.runId &&
            m.blocks.some((b) => b.kind === "ask" && b.status !== "answered"),
        );
        expect(
          request,
          JSON.stringify({
            text,
            hasRun: Boolean(sent.runId),
            active: view.run?.status,
            recent: view.messages.slice(-4).map((m) => [m.role, m.blocks.map((b) => b.kind)]),
          }),
        ).toBeDefined();
        return request!;
      }, wait);
      const telegramPrompt = await vi.waitFor(async () => {
        const receipt = await asSystem(app.prisma).telegramReceipt.findFirst({
          where: { messageId: request.id, key: { contains: ":card:" } },
        });
        const card = telegram.requests
          .slice(start)
          .find(
            (r) =>
              r.message_id === receipt?.telegramId &&
              r.method === "sendMessage" &&
              r.reply_markup?.inline_keyboard.some((row) => row.some((b) => b.callback_data)),
          );
        expect(card).toBeDefined();
        return card!;
      }, wait);
      return { request, telegramPrompt, runId: sent.runId };
    };
    const press = (card: FakeTelegram["requests"][number], index: number) => {
      const keys = card.reply_markup!.inline_keyboard.flat().filter((k) => k.callback_data);
      telegram.add({
        callback_query: {
          id: `card-click-${id++}`,
          from: user(owner),
          data: keys[index]!.callback_data,
          message: dm("prompt", card.message_id),
        },
      });
    };
    const handled = async (asked: Awaited<ReturnType<typeof waitForPrompt>>) =>
      vi.waitFor(async () => {
        const view = await thread();
        const msg = view.messages.find((m) => m.id === asked.request.id);
        const ask = msg?.blocks.find((b) => b.kind === "ask");
        expect(
          ask?.status,
          JSON.stringify({
            state: view.run?.status,
            question: asked.telegramPrompt.text,
            last: telegram.requests.slice(-4).map((r) => [r.method, r.text?.slice(0, 90)]),
          }),
        ).toBe("answered");
        expect(
          telegram.requests.some(
            (r) =>
              r.method === "editMessageText" &&
              r.message_id === asked.telegramPrompt.message_id &&
              !r.reply_markup?.inline_keyboard.length,
          ),
        ).toBe(true);
        expect(
          view.activeRuns?.some(
            (r) => r.id === asked.runId && !["completed", "failed", "cancelled"].includes(r.status),
          ) ?? false,
        ).toBe(false);
        return ask!;
      }, wait);
    const closedText = (messageId: number) =>
      telegram.requests.findLast(
        (r) => r.method === "editMessageText" && r.message_id === messageId,
      )?.text;
    const asked = await waitForPrompt("tappable choices");
    press(asked.telegramPrompt, 1);
    expect((await handled(asked)).answer).toMatch(/Seoul|choice-2/);
    expect(closedText(asked.telegramPrompt.message_id)).toContain("Seoul");
    const otherSide = await waitForPrompt("pick from these cities");
    await rpc("threads/answer", {
      botId,
      messageId: otherSide.request.id,
      runId: otherSide.runId,
      answer: "choice-1",
      clientNonce: "browser-answer",
    });
    press(otherSide.telegramPrompt, 2);
    expect((await handled(otherSide)).answer).toMatch(/Berlin|choice-1/);
    expect(closedText(otherSide.telegramPrompt.message_id)).toContain("Berlin");
    const custom = await waitForPrompt("tappable choices");
    const options = custom.telegramPrompt
      .reply_markup!.inline_keyboard.flat()
      .filter((k) => k.callback_data);
    press(
      custom.telegramPrompt,
      options.findIndex((k) => k.text === "Other answer"),
    );
    const prompt = await vi.waitFor(() => {
      const request = telegram.requests.findLast((r) => r.reply_markup?.force_reply);
      expect(request).toBeDefined();
      return request!;
    }, wait);
    const reply = { ...dm("Kyoto", id++), reply_to_message: dm("reply", prompt.message_id) };
    telegram.add({ message: reply });
    telegram.add({ message: reply });
    expect((await handled(custom)).answer).toBe("Kyoto");
    expect(closedText(custom.telegramPrompt.message_id)).not.toContain("Kyoto");
    expect(
      (await thread()).messages.some(
        (m) => m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === "Kyoto"),
      ),
    ).toBe(false);
    const free = await waitForPrompt("ask me which city");
    telegram.add({
      message: {
        ...dm("Osaka", id++),
        reply_to_message: dm("reply", free.telegramPrompt.message_id),
      },
    });
    expect((await handled(free)).answer).toBe("Osaka");
    const secure = await waitForPrompt("show a secret card");
    const privateValue = "TEST-DO-NOT-FORWARD";
    telegram.add({ message: dm(privateValue, id++) });
    telegram.add({
      message: {
        ...dm(privateValue, id++),
        reply_to_message: dm("secret request", secure.telegramPrompt.message_id),
      },
    });
    await vi.waitFor(async () => {
      const client = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({
        where: { botId },
      });
      expect(client.offset).toBe(telegram.updates.length + 1);
    }, wait);
    expect(JSON.stringify(await thread())).not.toContain(privateValue);
    expect(JSON.stringify(telegram.requests)).not.toContain(privateValue);
    press(secure.telegramPrompt, 0);
    expect((await handled(secure)).dismissed).toBe(true);
    await rpc("telegramClient/update", {
      botId,
      clientId: pair.clientId,
      action: { kind: "disconnect" },
    });
    expect(telegram.requests.some((r) => r.method === "deleteMyCommands")).toBe(true);
  }, 45_000);

  it("reuses the sealed token only for an explicit re-pair, consumes the previous invitation and preserves history", async () => {
    const pair = await requestPairing(botId, telegram);
    const originalStart = telegram.updates[0]!;
    await rpc("telegramClient/update", pair);
    const before = await rpc("threads/get", { botId });
    expect((await post("telegramClient/connect", { botId, replaceId: pair.clientId })).status).toBe(
      409,
    );
    const linked = await rpc("telegramClient/connect", {
      botId,
      replaceId: pair.clientId,
      rePair: true,
    });
    expect(linked.client.id).not.toBe(pair.clientId);
    expect(JSON.stringify(linked)).not.toContain(tokenFor(identity));
    expect(linked.client.ownerName).toBeNull();
    telegram.add({ message: originalStart.message });
    telegram.add({ message: dm("during re-pair", 721) });
    await vi.waitFor(async () => {
      const row = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({ where: { botId } });
      expect(row.offset).toBe(telegram.updates.length + 1);
    }, wait);
    expect((await rpc("telegramClient/get", { botId }))?.candidate).toBeNull();
    const code = new URL(linked.link).searchParams.get("start");
    telegram.add({ message: dm(`/start ${code}`, 722) });
    const review = await vi.waitFor(async () => {
      const client = await rpc("telegramClient/get", { botId });
      expect(client?.candidate?.code).toBeTruthy();
      return client!.candidate!;
    }, wait);
    await rpc("telegramClient/update", {
      botId,
      clientId: linked.client.id,
      action: { kind: "approve", code: review.code },
    });
    const after = await rpc("threads/get", { botId });
    expect(after.threadId).toBe(before.threadId);
    expect(after.messages.map((m) => m.id)).toEqual(before.messages.map((m) => m.id));
  });

  it("retrieves pending work from before pairing and settles the review without replaying the original conversation", async () => {
    const sent = await rpc("threads/send", {
      botId,
      text: "pick from these cities",
      clientNonce: "before-telegram-pairing",
    });
    const ask = await vi.waitFor(async () => {
      const view = await rpc("threads/get", { botId });
      const prompt = view.messages.find(
        (m) => m.runId === sent.runId && m.blocks.some((b) => b.kind === "ask"),
      );
      expect(view.run?.status).toBe("waiting_input");
      expect(prompt).toBeDefined();
      return prompt!;
    }, wait);
    const pair = await requestPairing(botId, telegram);
    await rpc("telegramClient/update", pair);
    const nextCard = (after: number) =>
      vi.waitFor(() => {
        const card = telegram.requests
          .slice(after)
          .find((req) => req.method === "sendMessage" && req.reply_markup?.inline_keyboard?.length);
        expect(card).toBeDefined();
        return card!;
      }, wait);
    await nextCard(0);
    expect(telegram.requests.some((req) => req.text?.includes("Berlin"))).toBe(false);
    const cursor = telegram.requests.length;
    telegram.add({ message: dm("/status", 62) });
    const status = await nextCard(cursor);
    const review = status.reply_markup!.inline_keyboard[0]![0]!.callback_data;
    const start = telegram.requests.length;
    telegram.add({
      callback_query: {
        id: "review-pending",
        from: user(owner),
        data: review,
        message: dm("status", status.message_id),
      },
    });
    const card = await nextCard(start);
    expect(
      card.reply_markup!.inline_keyboard.flat().some((key) => key.text.includes("Berlin")),
    ).toBe(true);
    await rpc("threads/answer", {
      botId,
      messageId: ask.id,
      runId: sent.runId,
      answer: "choice-1",
      clientNonce: "review-from-browser",
    });
    await vi.waitFor(() => {
      expect(
        telegram.requests.some(
          (r) =>
            r.method === "editMessageText" &&
            r.message_id === card.message_id &&
            !r.reply_markup?.inline_keyboard.length,
        ),
      ).toBe(true);
    }, wait);
    expect(
      telegram.requests.filter(
        (r) =>
          r.method === "sendMessage" &&
          r.reply_markup?.inline_keyboard?.flat().some((key) => key.text.includes("Berlin")),
      ),
    ).toHaveLength(1);
    expect(telegram.requests.some((r) => r.text?.includes("pick from these cities"))).toBe(false);
  });

  it("refuses a fresh Mini App launch if a restart assigns the bot to deployment messaging", async () => {
    const pair = await requestPairing(botId, telegram);
    const client = await rpc("telegramClient/update", pair);
    await fixture.restart(identity);
    try {
      expect((await rpc("telegramClient/get", { botId }))?.issue).toBe("inUse");
      const rejected = await fixture.app.app.request("/api/auth/telegram/launch", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ clientId: client!.id, initData: launch() }),
      });
      expect(rejected.status).toBe(401);
      const start = telegram.requests.length;
      await rpc("telegramClient/update", {
        botId,
        clientId: client!.id,
        action: { kind: "disconnect" },
      });
      expect(telegram.requests.slice(start).map((r) => r.method)).not.toContain("deleteMyCommands");
    } finally {
      await fixture.restart();
    }
  });
});
