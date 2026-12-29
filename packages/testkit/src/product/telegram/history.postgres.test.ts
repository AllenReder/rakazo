import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { callRequestClientNonce } from "@rakazo/core";
import { appendEvent, createThreadMessage } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../../discard-bot-intro.js";
import { asSystem } from "../../system-db.js";
import type { FakeTelegram } from "./fixture.js";
import { dm, owner, telegramFixture, user, wait } from "./fixture.js";

type Request = FakeTelegram["requests"][number];

describe.skipIf(!process.env.VERIFY_DATABASE)("Telegram history", () => {
  const fixture = telegramFixture();
  const { rpc, post } = fixture;
  const connect = async () => {
    const { botId, telegram } = fixture;
    await rpc("telegramClient/update", await fixture.requestPairing(botId, telegram));
    await vi.waitFor(
      () =>
        expect(
          telegram.requests.some(
            (r) => r.method === "sendMessage" && r.reply_markup?.inline_keyboard?.length,
          ),
        ).toBe(true),
      wait,
    );
  };
  async function send(event: Record<string, unknown>) {
    const { telegram, app, botId } = fixture;
    const from = telegram.requests.length;
    telegram.add(event);
    await vi.waitFor(async () => {
      const row = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({ where: { botId } });
      expect(row.offset).toBe(telegram.updates.length + 1);
    }, wait);
    return telegram.requests
      .slice(from)
      .filter((r) => r.method === "sendMessage" || r.method === "editMessageText");
  }
  const press = (card: Request, test: (label: string) => boolean) => {
    const data = card.reply_markup?.inline_keyboard
      ?.flat()
      .find((b) => test(b.text))?.callback_data;
    expect(data).toBeTruthy();
    return send({
      callback_query: {
        id: `tap-${fixture.telegram.updates.length}`,
        data,
        from: user(owner),
        message: dm("card", card.message_id),
      },
    });
  };

  it("searches the chosen thread before applying the result cap, including encrypted Chinese and group messages", async () => {
    const { app, botId, cookie } = fixture;
    const db = asSystem(app.prisma);
    const companion = await rpc("bots/create", {
      name: "Desk two",
      instructions: "",
      description: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, companion.id);
    const group = await rpc("groups/create", { name: "Two", botIds: [botId, companion.id] });
    const threadId = (await rpc("threads/get", { botId })).threadId;
    const groupThread = (await rpc("threads/get", { groupId: group.id })).threadId;
    const other = (await rpc("threads/get", { botId: companion.id })).threadId;
    const q = "山茶花";
    const create = (id: string, bot: string, text: string) =>
      createThreadMessage(db, {
        threadId: id,
        botId: bot,
        role: "bot",
        blocks: [{ kind: "text", text }],
      });
    const here = await create(threadId, botId, `${q} · private garden`);
    const together = await create(groupThread, botId, `${q} · shared garden`);
    for (let i = 0; i < 26; i++) await create(other, companion.id, `${q} · unrelated ${i}`);
    const groupMatches = await rpc("search/query", {
      q,
      within: { groupId: group.id, expectedThreadId: groupThread },
    });
    expect(groupMatches.hits.map((h) => h.messageId)).toEqual([together.id]);
    expect((await post("search/query", { q, within: { botId, expectedThreadId: other } })).ok).toBe(
      false,
    );
    await connect();
    const [results] = await send({ message: dm(`/search ${q}`, 81) });
    const labels = results?.reply_markup?.inline_keyboard.flat().map((b) => b.text) ?? [];
    expect(labels.filter((label) => label.includes(q))).toEqual([
      expect.stringContaining("private garden"),
    ]);
    const [selected] = await press(results!, (l) => l.includes(q));
    expect(selected?.text).toContain("private garden");
    const reply = dm("continue from this result", 82);
    await send({ message: { ...reply, reply_to_message: dm("found", selected!.message_id) } });
    const snapshot = await rpc("threads/get", { botId });
    expect(
      snapshot.messages.find(
        (m) =>
          m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === reply.text),
      )?.replyToMessageId,
    ).toBe(here.id);
  }, 30000);

  it("keeps long history, pins and the exact attachment tied to one message without replaying other chat contents", async () => {
    const { app, botId, telegram } = fixture;
    const db = asSystem(app.prisma);
    const threadId = (await rpc("threads/get", { botId })).threadId;
    const bytes = Buffer.from("original bytes");
    const name = "receipt.txt";
    const mimeType = "text/plain";
    const file = await rpc("artifacts/create", {
      botId,
      name,
      mimeType,
      contentBase64: bytes.toString("base64"),
      clientNonce: "file-before-pair",
    });
    const original = await createThreadMessage(db, {
      threadId,
      botId,
      role: "bot",
      blocks: [
        { kind: "text", text: `A long note ${"chapter ".repeat(560)}final paragraph` },
        {
          kind: "steps",
          steps: [
            { label: "Read notes", count: 1, note: `First ${"detail ".repeat(700)}last detail` },
          ],
        },
        { kind: "file", artifactId: file.id, name, mimeType, size: bytes.length },
      ],
    });
    await connect();
    expect(telegram.uploads).toHaveLength(0);
    const [list] = await send({ message: dm("/history", 112) });
    const [page] = await press(list!, (l) => l.includes("A long note"));
    expect(page!.text).toContain("A long note");
    expect(page!.text.length).toBeLessThanOrEqual(4096);
    const [last] = await press(page!, (l) => l.includes("2/2"));
    expect(last).toMatchObject({
      method: "editMessageText",
      message_id: page!.message_id,
      text: expect.stringContaining("final paragraph"),
    });
    const [activity] = await press(last!, (l) => l === "Activity");
    expect(activity).toMatchObject({ method: "sendMessage" });
    const [rest] = await press(activity!, (l) => l.includes("2/2"));
    expect(rest).toMatchObject({
      method: "editMessageText",
      message_id: activity!.message_id,
      text: expect.stringContaining("last detail"),
    });
    await press(last!, (l) => l.includes(name));
    expect(telegram.uploads).toEqual([
      { method: "sendDocument", name, bytes, chatId: String(owner) },
    ]);
    const [updated] = await press(last!, (l) => l === "Pin");
    expect(updated?.message_id).toBe(last!.message_id);
    await press(last!, (l) => l === "Pin");
    expect((await rpc("threads/pins", { botId })).some((p) => p.messageId === original.id)).toBe(
      true,
    );
    const attachment = telegram.requests.findLast((r) => r.method === "sendDocument")!;
    await send({
      message: {
        ...dm("verify the total", 113),
        reply_to_message: dm("document", attachment.message_id),
      },
    });
    const snapshot = await rpc("threads/get", { botId });
    expect(snapshot.messages.findLast((m) => m.role === "user")?.replyToMessageId).toBe(
      original.id,
    );
  });

  it("recovers an incoming call, ignores a missed call and applies a decline only to the ringing request", async () => {
    await connect();
    const { app, botId, telegram } = fixture;
    const db = asSystem(app.prisma);
    const { threadId } = await rpc("threads/get", { botId });
    const { spaceId } = await db.bot.findUniqueOrThrow({ where: { id: botId } });
    const record = async (reason: string, offset: number) => {
      const callId = randomUUID();
      const message = await createThreadMessage(db, {
        threadId,
        botId,
        role: "bot",
        clientNonce: callRequestClientNonce(callId),
        blocks: [
          {
            kind: "call_request",
            callId,
            reason,
            opening: "Hello",
            status: "ringing",
            expiresAt: new Date(Date.now() + offset).toISOString(),
          },
        ],
      });
      await appendEvent(db, {
        spaceId,
        threadId,
        botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "bot", callId },
      });
      return message.id;
    };
    await record("earlier check-in", -60_000);
    const current = await record("current check-in", 60_000);
    await fixture.restart();
    const call = await vi.waitFor(() => {
      const active = telegram.requests.find(
        (r) => r.method === "sendMessage" && r.text?.includes("current check-in"),
      );
      expect(
        active?.reply_markup?.inline_keyboard
          .flat()
          .some((b) => b.web_app && new URL(b.web_app.url).searchParams.get("open") === "call"),
      ).toBe(true);
      return active!;
    }, wait);
    const expired = telegram.requests.find(
      (r) => r.method === "sendMessage" && r.text?.includes("earlier check-in"),
    );
    expect(expired?.reply_markup?.inline_keyboard?.length ?? 0).toBe(0);
    await press(call, (l) => l === "Decline");
    await vi.waitFor(async () => {
      const message = (await rpc("threads/get", { botId })).messages.find((m) => m.id === current);
      expect(message?.blocks[0]).toMatchObject({ kind: "call_request", status: "declined" });
      expect(
        telegram.requests.some(
          (r) =>
            r.message_id === call.message_id &&
            r.method === "editMessageText" &&
            !r.reply_markup?.inline_keyboard.length,
        ),
      ).toBe(true);
    }, wait);
    await press(call, (l) => l === "Decline");
    expect(
      (await rpc("threads/get", { botId })).messages.find((m) => m.id === current)?.blocks[0],
    ).toMatchObject({ status: "declined" });
  });

  it("keeps reactions attached to the original message across Telegram events, private replies and a one-use picker", async () => {
    const { app, botId } = fixture;
    const db = asSystem(app.prisma);
    const { threadId } = await rpc("threads/get", { botId });
    const seed = (text: string) =>
      createThreadMessage(db, { botId, threadId, role: "bot", blocks: [{ kind: "text", text }] });
    const original = await seed("Blue garden gate");
    await seed("A later message");
    await connect();
    const [list] = await send({ message: dm("/history", 230) });
    const [item] = await press(list!, (l) => l.includes("Blue garden gate"));
    const parent = dm("gate", item!.message_id);
    const [picker] = await send({ message: { ...dm("/react", 231), reply_to_message: parent } });
    await press(picker!, (l) => l === "🎉");
    await press(picker!, (l) => l === "🎉");
    const quoted = { message: { ...dm("😂", 232), reply_to_message: parent } };
    await send(quoted);
    await send(quoted);
    const reaction = {
      chat: parent.chat,
      message_id: parent.message_id,
      user: user(owner),
      date: parent.date,
      old_reaction: [],
      new_reaction: [{ type: "emoji", emoji: "❤" }],
    };
    await send({ message_reaction: reaction });
    await send({
      message_reaction: { ...reaction, old_reaction: reaction.new_reaction, new_reaction: [] },
    });
    await send({ message_reaction: { ...reaction, user: user(owner + 1) } });
    const linked = (await rpc("threads/get", { botId })).messages.filter(
      (m) => m.replyToMessageId === original.id,
    );
    expect(
      linked.flatMap((m) => m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : []))),
    ).toEqual(["🎉", "😂", "❤️"]);
    expect(
      await db.run.count({ where: { sourceMessageId: { in: linked.map((m) => m.id) } } }),
    ).toBe(0);
  });

  async function reply(blocks: MessageBlock[], replyToMessageId?: string) {
    const { botId, app } = fixture;
    const db = asSystem(app.prisma);
    const { threadId } = await rpc("threads/get", { botId });
    const { spaceId } = await db.bot.findUniqueOrThrow({ where: { id: botId } });
    const m = await createThreadMessage(db, {
      threadId,
      botId,
      role: "bot",
      blocks,
      replyToMessageId,
    });
    const event = { spaceId, threadId, botId, payload: { messageId: m.id, role: "bot" } };
    await appendEvent(db, { ...event, type: "thread.message.created" });
    return {
      ...m,
      touch: () =>
        appendEvent(asSystem(fixture.app.prisma), { ...event, type: "thread.message.updated" }),
    };
  }
  const splitReplies = async (enabled: boolean) => {
    const { botId } = fixture;
    const client = await rpc("telegramClient/get", { botId });
    await rpc("telegramClient/update", {
      botId,
      clientId: client!.id,
      action: { kind: "preferences", splitReplies: enabled },
    });
  };

  it("sends a reply as several messages that ring once and still answer as one", async () => {
    await connect();
    const { botId, telegram } = fixture;
    const steps: MessageBlock = { kind: "steps", steps: [{ label: "Read notes", count: 1 }] };
    const from = telegram.requests.length;
    const text = "Saturday morning\n\n- Walk\n- Breakfast\n\nBring a coat.";
    const message = await reply([{ kind: "text", text }, steps]);
    // Stored events reach the receiver when it reconnects.
    await fixture.restart();
    const delivered = async (start: number, ending: string) =>
      vi.waitFor(() => {
        const sent = telegram.requests
          .slice(start)
          .filter((r) => r.method === "sendMessage" || r.method === "sendRichMessage");
        expect(sent.at(-1)?.text ?? sent.at(-1)?.rich_message?.markdown).toContain(ending);
        return sent;
      }, wait);
    const sent = await delivered(from, "Bring a coat");
    expect(sent.map((r) => r.rich_message?.markdown ?? r.text)).toEqual([
      "Saturday morning",
      "- Walk\n- Breakfast",
      "Bring a coat\\.",
    ]);
    expect(sent.map((r) => r.disable_notification)).toEqual([false, true, true]);
    expect(sent.map((r) => Boolean(r.reply_markup?.inline_keyboard.length))).toEqual([
      false,
      false,
      true,
    ]);
    await send({
      message: { ...dm("tea first", 901), reply_to_message: dm("item", sent[1]!.message_id) },
    });
    expect(
      (await rpc("threads/get", { botId })).messages.findLast((m) => m.role === "user")
        ?.replyToMessageId,
    ).toBe(message.id);
    // Its answer arrives on its own time, and must not land among the messages counted below.
    await delivered(from, "tea first");

    await splitReplies(false);
    const next = telegram.requests.length;
    await message.touch();
    await reply([{ kind: "text", text: "One\n\nTwo" }]);
    await fixture.restart();
    const whole = await delivered(next, "Two");
    expect(whole.filter((r) => r.text?.includes("One"))).toHaveLength(1);
    // The earlier reply keeps its layout. Nothing it shows changed, so nothing is sent again.
    expect(
      telegram.requests.slice(next).some((r) => sent.some((s) => s.message_id === r.message_id)),
    ).toBe(false);
    expect(
      await asSystem(fixture.app.prisma).telegramReceipt.count({
        where: { messageId: message.id, key: { startsWith: `message:${message.id}:` } },
      }),
    ).toBe(3);
  });

  it("keeps the original long formatted reply and its quote, splitting only a rejected rich message", async () => {
    await connect();
    await splitReplies(false);
    const { botId, telegram } = fixture;
    const add = (text: string, replyToMessageId?: string) =>
      reply([{ kind: "text", text }], replyToMessageId);
    const part = await add(`# First report\n\n${"item ".repeat(980)}end marker`);
    const rich = `# Second report\n\n| Name | Price |\n| --- | --- |\n| Blue | 2 |\n\n${"line ".repeat(980)}rich ending`;
    const second = await add(rich, part.id);
    telegram.richFailures.push(400);
    const before = telegram.requests.length;
    await fixture.restart();
    const card = await vi.waitFor(() => {
      const found = telegram.requests.slice(before).find((r) => r.method === "sendRichMessage");
      expect(found?.rich_message?.markdown).toBe(rich);
      return found!;
    }, wait);
    const regular = telegram.requests.slice(before).filter((r) => r.method === "sendMessage");
    expect(regular.length).toBeGreaterThan(1);
    expect(regular[0]!.text).toContain("First report");
    expect(regular.at(-1)?.text).toContain("end marker");
    expect(regular.every((r) => r.text.length <= 4096)).toBe(true);
    expect(card.reply_parameters?.message_id).toBe(regular[0]!.message_id);
    expect(regular.some((r) => r.text.includes("Second report"))).toBe(false);
    await send({
      message: { ...dm("review the table", 352), reply_to_message: dm("rich", card.message_id) },
    });
    expect(
      (await rpc("threads/get", { botId })).messages.findLast((m) => m.role === "user")
        ?.replyToMessageId,
    ).toBe(second.id);
  });

  it("accepts a rich Telegram document with nested media, and refuses a whole oversized collection before download", async () => {
    await connect();
    const { botId, telegram } = fixture;
    const file = (name: string) => ({
      type: "document",
      document: { file_id: name, file_name: name, file_size: 5, mime_type: "text/plain" },
    });
    const rich = (id: number, parts: unknown[]) => ({
      message: {
        ...dm("", id),
        text: undefined,
        rich_message: {
          blocks: [
            { type: "heading", size: 2, text: "Delivery plan" },
            {
              type: "paragraph",
              text: ["Open ", { type: "url", text: "notes", url: "https://example.test/plan" }],
            },
            { type: "details", summary: "References", blocks: parts },
          ],
        },
      },
    });
    telegram.files.set("one.txt", Buffer.from("first"));
    telegram.files.set("two.txt", Buffer.from("other"));
    await send(rich(501, [file("one.txt"), file("two.txt")]));
    const message = (await rpc("threads/get", { botId })).messages.findLast(
      (m) => m.role === "user",
    )!;
    const body = message.blocks.find((b) => b.kind === "text");
    expect(body?.text).toContain("## Delivery plan");
    expect(body?.text).toContain("[notes](https://example.test/plan)");
    expect(message.blocks.flatMap((b) => (b.kind === "file" ? [b.name] : []))).toEqual([
      "one.txt",
      "two.txt",
    ]);
    expect(telegram.downloads).toBe(2);
    await send(
      rich(
        502,
        Array.from({ length: 50 }, () => file("one.txt")),
      ),
    );
    expect(telegram.downloads).toBe(2);
  });

  it("offers only this chat's files and attaches the exact version selected on the phone", async () => {
    const { app, botId, cookie, telegram } = fixture;
    const peer = await rpc("bots/create", {
      name: "Archive",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, peer.id);
    const { id: groupId } = await rpc("groups/create", {
      name: "Archive group",
      botIds: [botId, peer.id],
    });
    const upload = (name: string, body: string, room?: string) =>
      rpc("artifacts/create", {
        ...(room ? { groupId: room } : { botId }),
        name,
        mimeType: "text/plain",
        contentBase64: Buffer.from(body).toString("base64"),
        clientNonce: `test-file-${body}`,
      });
    const name = "itinerary.txt";
    await upload(name, "first");
    const latest = await upload(name, "second updated version");
    const shared = await upload("team-only.txt", "team", groupId);
    await upload("team-notes.txt", "shared", groupId);
    const groupFiles = await rpc("artifacts/listSpace", { groupId, limit: 1 });
    expect(groupFiles.items[0]?.groupId).toBe(groupId);
    expect(groupFiles.nextCursor).toBeTruthy();
    expect(
      (await post("artifacts/listSpace", { groupId: null, cursor: groupFiles.nextCursor })).status,
    ).toBe(400);
    expect(
      (await rpc("artifacts/listSpace", { groupId })).items.some((f) => f.id === shared.id),
    ).toBe(true);
    await connect();
    const [list] = await send({ message: dm("/files", 600) });
    expect(
      list?.reply_markup?.inline_keyboard.flat().some((k) => k.text.includes("team-only")),
    ).toBe(false);
    const [versions] = await press(list!, (l) => l.includes(name));
    await press(versions!, (l) => l.includes("v1"));
    await press(versions!, (l) => l.includes("v2"));
    expect(telegram.uploads.map((f) => f.bytes.toString())).toEqual([
      "first",
      "second updated version",
    ]);
    const last = telegram.requests.findLast((r) => r.method === "sendDocument");
    await send({
      message: {
        ...dm("look up the date here", 601),
        reply_to_message: dm("document", last!.message_id),
      },
    });
    const current = (await rpc("threads/get", { botId })).messages.findLast(
      (m) => m.role === "user",
    );
    expect(current?.blocks).toContainEqual(
      expect.objectContaining({ kind: "file", artifactId: latest.id }),
    );
  });

  it("sends a Mini App version privately once, refuses other chats, and lets a reply reference the selected version", async () => {
    const { botId, app, cookie, telegram } = fixture;
    const peer = await rpc("bots/create", {
      name: "Neighbor",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, peer.id);
    const group = await rpc("groups/create", { name: "Private project", botIds: [botId, peer.id] });
    const upload = (scope: { botId: string } | { groupId: string }, value: string) =>
      rpc("artifacts/create", {
        ...scope,
        name: "notes.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from(value).toString("base64"),
        clientNonce: randomUUID(),
      });
    const first = await upload({ botId }, "chosen version");
    await upload({ botId }, "newer text");
    const other = await upload({ botId: peer.id }, "other bot");
    const shared = await upload({ groupId: group.id }, "group copy");
    await connect();
    const clientId = (await rpc("telegramClient/get", { botId }))!.id;
    const transfer = (artifactId: string, clientNonce = randomUUID()) =>
      post("telegramClient/update", {
        botId,
        clientId,
        action: { kind: "sendFile", artifactId, clientNonce },
      });
    for (const file of [other, shared])
      expect((await transfer(file.id)).status).toBeGreaterThanOrEqual(400);
    expect(telegram.uploads).toHaveLength(0);
    const nonce = randomUUID();
    const attempts = await Promise.all([transfer(first.id, nonce), transfer(first.id, nonce)]);
    expect(attempts.some((r) => r.ok)).toBe(true);
    expect(attempts.every((r) => r.ok || r.status === 409)).toBe(true);
    expect((await transfer(first.id, nonce)).ok).toBe(true);
    expect(telegram.uploads).toEqual([
      expect.objectContaining({
        chatId: String(owner),
        name: first.name,
        method: "sendDocument",
        bytes: Buffer.from("chosen version"),
      }),
    ]);
    const saved = telegram.requests.findLast((r) => r.method === "sendDocument")!;
    await send({
      message: { ...dm("use this copy", 733), reply_to_message: dm("notes", saved.message_id) },
    });
    const followUp = (await rpc("threads/get", { botId })).messages.findLast(
      (m) => m.role === "user",
    );
    expect(followUp?.blocks).toContainEqual(
      expect.objectContaining({ kind: "file", artifactId: first.id }),
    );
    await rpc("telegramClient/update", { botId, clientId, action: { kind: "disconnect" } });
    expect((await transfer(first.id)).status).toBe(409);
    expect(telegram.uploads).toHaveLength(1);
  });

  it("clears the buttons of an unanswered question stopped on the web, including its on-demand Telegram review", async () => {
    const { telegram, botId } = fixture;
    await connect();
    await rpc("threads/send", {
      botId,
      text: "tappable choices",
      clientNonce: "stop-active-request",
    });
    const first = await vi.waitFor(() => {
      const req = telegram.requests.find(
        (r) =>
          r.method === "sendMessage" &&
          r.reply_markup?.inline_keyboard.flat().some((b) => b.text.includes("Berlin")),
      );
      expect(req).toBeDefined();
      return req!;
    }, wait);
    const [status] = await send({ message: dm("/status", 3011) });
    const [copy] = await press(status!, (l) => l.startsWith("Review"));
    expect(copy!.message_id).not.toBe(first.message_id);
    await rpc("threads/stop", { botId });
    await vi.waitFor(() => {
      const retired = telegram.requests
        .filter(
          (r) => r.method === "editMessageReplyMarkup" && !r.reply_markup?.inline_keyboard.length,
        )
        .map((r) => r.message_id);
      expect(retired).toEqual(expect.arrayContaining([first.message_id, copy!.message_id]));
    }, wait);
    await press(first, (l) => l.includes("Berlin"));
    const after = await rpc("threads/get", { botId });
    expect(after.activeRuns).toHaveLength(0);
    expect(
      after.messages.some(
        (m) => m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === "Berlin"),
      ),
    ).toBe(false);
  });

  it("changes shared chat preferences without changing the bot's own Telegram switches", async () => {
    await connect();
    const { botId } = fixture;
    const info = () => rpc("bots/get", { botId });
    const previous = await info();
    const client = await rpc("telegramClient/get", { botId });
    const [menu] = await send({ message: dm("/alerts", 700) });
    const [pinned] = await press(menu!, (l) => l === (previous.pinned ? "Unpin chat" : "Pin chat"));
    expect((await info()).pinned).toBe(!previous.pinned);
    const [muted] = await press(pinned!, (l) => l === "Mute chat");
    expect((await info()).muted).toBe(true);
    const [snoozed] = await press(muted!, (l) => l === "Snooze 1 h");
    expect(Date.parse((await info()).snoozedUntil!)).toBeGreaterThan(Date.now() + 3500_000);
    await press(snoozed!, (l) => l === "Unsnooze");
    expect((await info()).snoozedUntil).toBeNull();
    expect(await rpc("telegramClient/get", { botId })).toEqual(client);
    await rpc("threads/mute", { botId, muted: false });
    await rpc("bots/update", { botId, pinned: previous.pinned });
  });

  it("links only enabled workspace apps and paired bots, with attention state but no private message snippets", async () => {
    const { app, cookie, second } = fixture;
    const other = await rpc("bots/create", {
      name: "Assistant two",
      instructions: "",
      description: "",
      notifyOnFinish: true,
    });
    await discardBotIntroRun(app, cookie, other.id);
    await connect();
    const [menu] = await send({ message: dm("/app", 706) });
    const apps = menu!
      .reply_markup!.inline_keyboard.flat()
      .flatMap((b) => (b.web_app ? [new URL(b.web_app.url).searchParams.get("open")] : []));
    expect(apps).toContain("calendar");
    expect(apps).toContain("link:manual");
    expect(apps).not.toContain("dashboard");
    expect(apps).not.toContain("mail");
    const [empty] = await send({ message: dm("/bots", 707) });
    expect(
      empty!.reply_markup!.inline_keyboard.flat().some((b) => b.url?.includes(second.username)),
    ).toBe(false);
    await rpc("telegramClient/update", await fixture.requestPairing(other.id, second));
    await rpc("threads/send", {
      botId: other.id,
      text: "pick from these cities",
      clientNonce: "directory-pending",
    });
    await vi.waitFor(
      async () =>
        expect((await rpc("threads/get", { botId: other.id })).run?.status).toBe("waiting_input"),
      wait,
    );
    const [directory] = await send({ message: dm("/bots", 708) });
    const link = directory!
      .reply_markup!.inline_keyboard.flat()
      .find((b) => b.url === `https://t.me/${second.username}`);
    expect(link?.text).toContain(other.name);
    expect(link?.text).toContain("Needs input");
    expect(JSON.stringify(directory)).not.toContain("Berlin");
    await rpc("threads/stop", { botId: other.id });
  });
});
