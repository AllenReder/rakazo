import { randomUUID } from "node:crypto";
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
});
