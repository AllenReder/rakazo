import { normalizeRunError } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asSystem } from "../../system-db.js";
import { dm, owner, telegramFixture, user, wait } from "./fixture.js";

describe.skipIf(!process.env.VERIFY_DATABASE)("Telegram delivery", () => {
  const fixture = telegramFixture();
  const { rpc } = fixture;

  beforeEach(async () => {
    const { telegram, botId } = fixture;
    const pair = await fixture.requestPairing(botId, telegram);
    await rpc("telegramClient/update", pair);
    await vi.waitFor(
      () =>
        expect(
          telegram.requests.some(
            (r) => r.method === "sendMessage" && r.reply_markup?.inline_keyboard.length,
          ),
        ).toBe(true),
      wait,
    );
  });

  const received = () =>
    vi.waitFor(async () => {
      const { app, botId, telegram } = fixture;
      const client = await asSystem(app.prisma).telegramClient.findUniqueOrThrow({
        where: { botId },
      });
      expect(client.offset).toBe(telegram.updates.length + 1);
    }, wait);

  it("joins Telegram media in order across pulls, keeps each quote and only uploads once on replay", async () => {
    const { botId, telegram } = fixture;
    const document = (name: string, id: number) => ({
      ...dm("", id),
      text: undefined,
      media_group_id: "study",
      document: { file_id: name, file_name: name, mime_type: "text/plain" },
      caption: id === 101 ? "album message" : undefined,
    });
    const first = document("a.txt", 101),
      last = document("b.txt", 102);
    telegram.files.set("a.txt", Buffer.from("first attachment"));
    telegram.files.set("b.txt", Buffer.from("second attachment"));
    telegram.add({ message: first });
    await new Promise<void>((resolve) => setImmediate(resolve));
    telegram.add({ message: last });
    await received();
    const thread = () => rpc("threads/get", { botId });
    const albumMessages = async () =>
      (await thread()).messages.filter(
        (m) =>
          m.role === "user" &&
          m.blocks.some((b) => b.kind === "text" && b.text === "album message"),
      );
    const messages = await albumMessages();
    expect(messages).toHaveLength(1);
    const files = messages[0]!.blocks.flatMap((b) => (b.kind === "file" ? [b] : []));
    expect(files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    const bytes = await Promise.all(
      files.map(async (f) =>
        Buffer.from(
          (await rpc("artifacts/get", { botId, artifactId: f.artifactId })).contentBase64,
          "base64",
        ).toString(),
      ),
    );
    expect(bytes).toEqual(["first attachment", "second attachment"]);
    telegram.add({ message: first });
    telegram.add({ message: last });
    telegram.add({ message: { ...dm("about the last item", 103), reply_to_message: last } });
    await received();
    expect(telegram.downloads).toBe(2);
    expect(await albumMessages()).toHaveLength(1);
    const reply = (await thread()).messages.find(
      (m) =>
        m.role === "user" &&
        m.blocks.some((b) => b.kind === "text" && b.text === "about the last item"),
    );
    expect(reply?.replyToMessageId).toBe(messages[0]!.id);
    expect(telegram.uploads).toHaveLength(0);
  });

  it("keeps untranscribed voice audio, rejects oversized files before download and sends browser files natively", async () => {
    const { botId, telegram } = fixture;
    const voice = Buffer.from("OggS test audio");
    telegram.files.set("memo", voice);
    telegram.add({
      message: {
        ...dm("", 201),
        text: undefined,
        voice: { file_id: "memo", mime_type: "audio/ogg" },
      },
    });
    await received();
    const snapshot = await rpc("threads/get", { botId });
    const file = snapshot.messages
      .flatMap((m) => m.blocks)
      .find((b) => b.kind === "file" && b.name === "voice.ogg");
    if (file?.kind !== "file") throw new Error("Missing voice file");
    const saved = await rpc("artifacts/get", { botId, artifactId: file.artifactId });
    expect(Buffer.from(saved.contentBase64, "base64")).toEqual(voice);
    const calls = telegram.downloads;
    telegram.add({
      message: {
        ...dm("", 202),
        text: undefined,
        document: { file_id: "large", file_name: "large.txt", file_size: 32 * 1024 * 1024 },
      },
    });
    await received();
    expect(telegram.downloads).toBe(calls);
    const contents = Buffer.from("a shared document");
    const shared = await rpc("artifacts/create", {
      botId,
      name: "project.txt",
      mimeType: "text/plain",
      contentBase64: contents.toString("base64"),
      clientNonce: "browser-file",
    });
    await rpc("threads/send", {
      botId,
      text: "check my document",
      artifactIds: [shared.id],
      clientNonce: "browser-send-file",
    });
    await vi.waitFor(
      () =>
        expect(telegram.uploads).toContainEqual({
          method: "sendDocument",
          name: "project.txt",
          bytes: contents,
          chatId: String(owner),
        }),
      wait,
    );
  });

  it("recovers a missed browser turn after restart without replaying sent messages, callbacks or a user's turn", async () => {
    const { telegram, botId } = fixture;
    const first = dm("received before restart", 301);
    telegram.add({ message: first });
    await received();
    const deliveries = (text: string) =>
      telegram.requests.filter((r) => r.method === "sendMessage" && r.text?.includes(text));
    await vi.waitFor(() => expect(deliveries(first.text)).toHaveLength(1), wait);
    telegram.deliveryOutage = true;
    await rpc("threads/send", {
      botId,
      text: "while unreachable",
      clientNonce: "web-during-outage",
    });
    await vi.waitFor(() => expect(telegram.failedDeliveries).toBeGreaterThan(0), wait);
    telegram.deliveryOutage = false;
    await fixture.restart();
    telegram.add({ message: first });
    telegram.add({ message: dm("received after restart", 302) });
    await received();
    await vi.waitFor(() => {
      expect(deliveries("while unreachable")).toHaveLength(2);
      expect(deliveries("received after restart")).toHaveLength(1);
    }, wait);
    expect(deliveries(first.text)).toHaveLength(1);
    const state = await rpc("threads/get", { botId });
    expect(
      state.messages.filter(
        (m) =>
          m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === first.text),
      ),
    ).toHaveLength(1);
  }, 30_000);

  it("accepts the first lower update ID after a long absence and keeps its new cursor on restart", async () => {
    const { app, botId, telegram } = fixture;
    await received();
    const offsetAt = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    await asSystem(app.prisma).telegramClient.update({
      where: { botId },
      data: { offset: 1_000_000, offsetAt },
    });
    telegram.updates.length = 0;
    await fixture.restart();
    const message = dm("back after a break", 367);
    telegram.add({ message });
    await received();
    const current = await asSystem(fixture.app.prisma).telegramClient.findUniqueOrThrow({
      where: { botId },
    });
    expect(current.offsetAt.getTime()).toBeGreaterThan(offsetAt.getTime());
    await fixture.restart();
    telegram.add({ message: dm("/status", 368) });
    await received();
    const history = await rpc("threads/get", { botId });
    expect(
      history.messages.filter(
        (m) =>
          m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === message.text),
      ),
    ).toHaveLength(1);
  });

  it("links the correct account, separates searches from prompts and marks the selected message read", async () => {
    const { telegram, botId, origin } = fixture;
    const client = await rpc("telegramClient/get", { botId });
    const menu = telegram.requests.find((r) => r.method === "setChatMenuButton");
    expect(menu?.chat_id).toBe(String(owner));
    const url = new URL(menu!.menu_button!.web_app!.url);
    expect(url.origin).toBe(origin);
    expect(url.searchParams.get("client")).toBe(client?.id);
    const q = "sunflower";
    telegram.add({ message: dm(`data for ${q} index`, 401) });
    telegram.add({ message: dm("/search", 402) });
    await received();
    const prompt = telegram.requests.find((r) => r.reply_markup?.force_reply);
    expect(prompt).toBeDefined();
    telegram.add({
      message: { ...dm(q, 403), reply_to_message: dm("search", prompt!.message_id) },
    });
    telegram.add({ message: { ...dm("/unread", 404), reply_to_message: dm("anchor", 401) } });
    await received();
    expect(
      telegram.requests.some((r) =>
        r.reply_markup?.inline_keyboard?.flat().some((b) => b.text.includes(q)),
      ),
    ).toBe(true);
    const snapshot = await rpc("threads/get", { botId });
    expect(
      snapshot.messages.some(
        (m) => m.role === "user" && m.blocks.some((b) => b.kind === "text" && b.text === q),
      ),
    ).toBe(false);
    const anchor = snapshot.messages.find((m) =>
      m.blocks.some((b) => b.kind === "text" && b.text.includes("data for sunflower")),
    )!;
    telegram.add({ message: { ...dm("/read", 405), reply_to_message: dm("anchor", 401) } });
    await received();
    const read = await asSystem(fixture.app.prisma).threadRead.findFirstOrThrow({
      where: { threadId: snapshot.threadId },
    });
    expect(read.lastReadSeq).toBe(anchor.seq);
  });

  it("streams a live draft and only stops the owned run the phone saw, even after another run starts", async () => {
    const { telegram, botId } = fixture;
    const run = async (clientNonce: string) => {
      const next = telegram.requests.length;
      const sent = await rpc("threads/send", { botId, text: "work until I stop", clientNonce });
      const draft = await vi.waitFor(() => {
        const item = telegram.requests
          .slice(next)
          .find((r) => r.method === "sendMessageDraft" && r.can_stop && r.draft_id);
        expect(item).toBeDefined();
        return item!.draft_id!;
      }, wait);
      const state = async () =>
        (await asSystem(fixture.app.prisma).run.findUniqueOrThrow({ where: { id: sent.runId! } }))
          .status;
      return { draft, state };
    };
    const stop = (draft_id: number) =>
      telegram.add({
        stopped_message_generation: { draft_id, chat: { id: owner, type: "private" } },
      });
    const first = await run("tg-draft-1");
    stop(first.draft);
    await vi.waitFor(async () => expect(await first.state()).toBe("cancelled"), wait);
    const second = await run("tg-draft-2");
    stop(first.draft);
    await received();
    expect(await second.state()).toBe("running");
    telegram.add({ message: dm("/stop", 410) });
    await vi.waitFor(async () => expect(await second.state()).toBe("cancelled"), wait);
  }, 35_000);

  it("falls back to a single editable status with a run-bound Stop when native drafts are unavailable", async () => {
    const { telegram, botId } = fixture;
    telegram.rejectDraft = true;
    const sent = await rpc("threads/send", {
      botId,
      text: "work until I stop",
      clientNonce: "tg-fallback",
    });
    const status = await vi.waitFor(async () => {
      const link = await asSystem(fixture.app.prisma).telegramReceipt.findFirst({
        where: { key: `work:${sent.runId}` },
      });
      const card = telegram.requests.find((r) => r.message_id === link?.telegramId);
      expect(card?.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data)).toBe(true);
      return card!;
    }, wait);
    const stop = status.reply_markup!.inline_keyboard.flat().find((b) => b.callback_data)!;
    telegram.add({
      callback_query: {
        id: "stop-fallback",
        from: dm("", 1).from,
        data: stop.callback_data,
        message: dm("progress", status.message_id),
      },
    });
    await vi.waitFor(async () => {
      const state = await asSystem(fixture.app.prisma).run.findUniqueOrThrow({
        where: { id: sent.runId! },
      });
      expect(state.status).toBe("cancelled");
      expect(
        telegram.requests.some(
          (r) =>
            r.message_id === status.message_id &&
            r.method === "editMessageText" &&
            !r.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data),
        ),
      ).toBe(true);
    }, wait);
    expect(
      telegram.requests.filter(
        (r) => r.method === "sendMessage" && r.message_id === status.message_id,
      ),
    ).toHaveLength(1);
  }, 25_000);

  it("keeps Telegram links and verified excerpts, and only submits the latest edit after confirmation", async () => {
    const { telegram, botId } = fixture;
    const source = {
      ...dm("read these notes today", 600),
      entities: [{ type: "text_link", offset: 11, length: 5, url: "https://example.test/read" }],
    };
    telegram.add({ message: source });
    telegram.add({
      message: {
        ...dm("why this excerpt?", 601),
        quote: { text: "read these", position: 0 },
        reply_to_message: source,
      },
    });
    await received();
    const mine = async () =>
      (await rpc("threads/get", { botId })).messages.filter((m) => m.role === "user");
    const initial = await mine();
    const message = initial.find((m) =>
      m.blocks.some((b) => b.kind === "text" && b.text.includes("https://example.test/read")),
    );
    expect(message).toBeDefined();
    expect(initial.find((m) => m.replyToMessageId === message!.id)?.replyQuote).toBe("read these");
    const offer = async (text: string, edit_date: number) => {
      const edit = { ...dm(text, 600), edit_date };
      const start = telegram.requests.length;
      telegram.add({ edited_message: edit });
      await received();
      const notice = telegram.requests
        .slice(start)
        .find(
          (r) =>
            r.reply_markup?.inline_keyboard?.[0]?.length === 2 &&
            r.reply_markup.inline_keyboard[0]?.every((b) => b.callback_data),
        );
      expect(notice).toBeDefined();
      return {
        data: notice!.reply_markup!.inline_keyboard[0]![0]!.callback_data,
        message: { ...dm("edit", notice!.message_id), reply_to_message: edit },
      };
    };
    const a = await offer("first revision", 123);
    const b = await offer("latest revision", 124);
    const click = (id: string, action: typeof a) =>
      telegram.add({ callback_query: { from: source.from, id, ...action } });
    click("old-edit", a);
    await received();
    expect((await mine()).length).toBe(initial.length);
    click("current-edit", b);
    click("current-edit-again", b);
    await received();
    const updated = await mine();
    expect(updated.length).toBe(initial.length + 1);
    expect(updated.at(-1)?.replyToMessageId).toEqual(message!.id);
    expect(
      updated.at(-1)?.blocks.some((b) => b.kind === "text" && b.text === "latest revision"),
    ).toBe(true);
  });

  it("shares only confirmed contact fields and a single fixed place, never a live location or an edited card", async () => {
    const { app, botId, telegram } = fixture;
    const mine = async () =>
      (await rpc("threads/get", { botId })).messages.filter((m) => m.role === "user");
    const before = await mine();
    const contact = {
      first_name: "Sample",
      phone_number: "+1 202 555 0138",
      vcard: "NOTE:private-card-notes",
      user_id: 543210,
    };
    const location = { latitude: 11.123, longitude: -23.456 };
    const card = { ...dm("", 611), text: undefined, contact };
    const fixed = {
      ...dm("", 612),
      text: undefined,
      venue: { title: "Station", address: "Test Road", location },
      location,
    };
    const live = { ...dm("", 613), text: undefined, location: { ...location, live_period: 900 } };
    const skipped = { ...card, message_id: 614 };
    const changed = { ...fixed, message_id: 615 };
    for (const message of [card, fixed, live, skipped, changed]) telegram.add({ message });
    telegram.add({ edited_message: { ...live, edit_date: live.date + 5 } });
    await received();
    const offer = (id: number) =>
      telegram.requests.find((r) => r.reply_parameters?.message_id === id);
    expect(offer(live.message_id)?.reply_markup).toBeUndefined();
    expect(await mine()).toHaveLength(before.length);
    const pending = JSON.stringify(await asSystem(app.prisma).telegramAction.findMany({}));
    for (const value of [contact.phone_number, contact.vcard, "Station", "11.123"])
      expect(pending).not.toContain(value);
    const press = (original: typeof card | typeof fixed, index = 0) => {
      const prompt = offer(original.message_id)!;
      telegram.add({
        callback_query: {
          id: `share-${telegram.updates.length}`,
          from: user(owner),
          data: prompt.reply_markup!.inline_keyboard[0]![index]!.callback_data,
          message: { ...dm("share", prompt.message_id), reply_to_message: original },
        },
      });
    };
    press(skipped, 1);
    press(skipped);
    press({ ...changed, venue: { ...changed.venue, title: "Different point" } });
    await received();
    expect(await mine()).toHaveLength(before.length);
    press(card);
    press(card);
    press(fixed);
    await received();
    const sent = (await mine()).slice(before.length);
    expect(sent).toHaveLength(2);
    const text = sent.flatMap((m) => m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])));
    expect(text).toEqual(["Sample\n+1 202 555 0138", "Station\nTest Road\n11.123, -23.456"]);
  });

  it("uses the selected speech connection both ways and only speaks automatically after voice input", async () => {
    const { botId, telegram } = fixture;
    const link = await rpc("telegramClient/get", { botId });
    vi.stubEnv("AGENT_RUNTIME", "scripted");
    try {
      await rpc("voice/connect", { provider: "scripted", apiKey: "scripted-speech-only" });
      await rpc("telegramClient/update", {
        botId,
        clientId: link!.id,
        action: {
          kind: "preferences",
          language: "en",
          detailed: true,
          muted: false,
          voice: "voice",
        },
      });
      telegram.files.set("recording", Buffer.from("test recording"));
      telegram.add({
        message: {
          ...dm("", 711),
          text: undefined,
          voice: { file_id: "recording", mime_type: "audio/ogg" },
        },
      });
      await received();
      await vi.waitFor(
        () => expect(telegram.uploads.some((f) => f.method === "sendVoice")).toBe(true),
        wait,
      );
      expect(
        telegram.requests.some(
          (r) => r.reply_parameters?.message_id === 711 && r.text?.includes("test microphone"),
        ),
      ).toBe(true);
      const snapshot = await rpc("threads/get", { botId });
      const recorded = snapshot.messages.find(
        (m) =>
          m.role === "user" &&
          m.blocks.some((b) => b.kind === "text" && b.text.includes("test microphone")),
      );
      expect(recorded).toBeDefined();
      expect(recorded?.blocks.some((b) => b.kind === "file")).toBe(false);
      telegram.add({ message: dm("a plain text turn", 712) });
      await received();
      await vi.waitFor(
        () =>
          expect(
            telegram.requests.some(
              (r) => r.method === "sendMessage" && r.text?.includes("a plain text turn"),
            ),
          ).toBe(true),
        wait,
      );
      expect(telegram.uploads.filter((f) => f.method === "sendVoice")).toHaveLength(1);
    } finally {
      await rpc("voice/disconnect", { provider: "scripted" });
      vi.unstubAllEnvs();
    }
  });

  it("binds approval to the reviewed details and removes controls after the valid decision", async () => {
    const { telegram, botId } = fixture;
    const sent = await rpc("threads/send", {
      botId,
      text: "fetch approval card",
      clientNonce: "review-card",
    });
    const prompt = await vi.waitFor(() => {
      const card = telegram.requests.find(
        (r) =>
          r.text?.includes("docs.example.test") && r.reply_markup?.inline_keyboard[0]?.length === 2,
      );
      expect(card).toBeDefined();
      return card!;
    }, wait);
    const state = async () =>
      (await rpc("threads/get", { botId })).messages.find(
        (m) =>
          m.runId === sent.runId && m.blocks.some((b) => b.kind === "ask" && b.approvalEffectId),
      );
    const original = await state();
    expect(original).toBeDefined();
    const change = async (updated: boolean) =>
      asSystem(fixture.app.prisma).message.update({
        where: { id: original!.id },
        data: {
          blocks: original!.blocks.map((b) =>
            updated && b.kind === "ask" ? { ...b, detail: "Revised review" } : b,
          ),
        },
      });
    const deny = (id: string) =>
      telegram.add({
        callback_query: {
          id,
          from: dm("", 1).from,
          data: prompt.reply_markup!.inline_keyboard[0]![1]!.callback_data,
          message: dm("check", prompt.message_id),
        },
      });
    await change(true);
    deny("outdated-review");
    await received();
    expect((await state())?.blocks.find((b) => b.kind === "ask")?.status).toBe("pending");
    await change(false);
    deny("matching-review");
    await vi.waitFor(async () => {
      expect((await state())?.blocks.find((b) => b.kind === "ask")?.answer).toBe("deny");
      expect(
        telegram.requests.some(
          (r) =>
            r.method === "editMessageText" &&
            r.message_id === prompt.message_id &&
            !r.reply_markup?.inline_keyboard.length,
        ),
      ).toBe(true);
    }, wait);
  });

  it("rejects stale routine controls and stops the selected execution without changing its schedule", async () => {
    const { telegram, botId } = fixture;
    const task = await rpc("routines/create", {
      botId,
      name: "Daily review",
      prompt: "First task",
      crons: ["0 2 * * *"],
    });
    telegram.add({ message: dm("/tasks", 810) });
    await received();
    const menu = telegram.requests.find((r) =>
      r.reply_markup?.inline_keyboard?.flat().some((b) => b.text.includes(task.name)),
    );
    expect(menu).toBeDefined();
    const click = async (data: string, id: string) => {
      const from = telegram.requests.length;
      telegram.add({
        callback_query: {
          id,
          from: dm("", 1).from,
          data,
          message: dm("routine", menu!.message_id),
        },
      });
      await received();
      return telegram.requests
        .slice(from)
        .findLast((r) => r.method === "editMessageText" && r.message_id === menu!.message_id);
    };
    const selected = await click(
      menu!.reply_markup!.inline_keyboard[0]![0]!.callback_data!,
      "select",
    );
    await rpc("routines/update", { routineId: task.id, prompt: "work until I stop" });
    const current = await click(
      selected!.reply_markup!.inline_keyboard[0]![0]!.callback_data!,
      "stale-run",
    );
    const history = async () => (await rpc("routines/history", { routineId: task.id })).runs;
    expect(await history()).toHaveLength(0);
    const running = await click(
      current!.reply_markup!.inline_keyboard[0]![0]!.callback_data!,
      "run-current",
    );
    await vi.waitFor(async () => expect((await history())[0]?.status).toBe("running"), wait);
    const stopped = await click(
      running!.reply_markup!.inline_keyboard[0]![0]!.callback_data!,
      "stop-current",
    );
    await vi.waitFor(async () => expect((await history())[0]?.status).toBe("cancelled"), wait);
    const view = await click(
      stopped!.reply_markup!.inline_keyboard[1]![0]!.callback_data!,
      "task-history",
    );
    expect(view?.text).toContain(task.name);
    expect((await rpc("routines/list", { botId })).find((r) => r.id === task.id)?.active).toBe(
      false,
    );
  }, 35_000);

  it("suspends the receiver and revokes Mini App sessions when the bot is archived, then resumes on restore", async () => {
    const { botId, telegram, app } = fixture;
    const db = asSystem(app.prisma);
    const link = await db.telegramClient.findUniqueOrThrow({ where: { botId } });
    const session = await db.session.create({
      data: {
        id: "archived-test-login",
        userId: link.userId,
        telegramClientId: link.id,
        token: "local-archive-fixture",
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    await rpc("bots/archive", { botId });
    try {
      await vi.waitFor(async () => {
        expect(await db.session.findUnique({ where: { id: session.id } })).toBeNull();
      }, wait);
    } finally {
      await rpc("bots/restore", { botId });
    }
    await rpc("threads/send", { botId, text: "after bot restore", clientNonce: "after-archive" });
    await vi.waitFor(
      () =>
        expect(
          telegram.requests.some(
            (r) => r.method === "sendMessage" && r.text?.includes("after bot restore"),
          ),
        ).toBe(true),
      wait,
    );
    expect((await rpc("telegramClient/get", { botId }))?.id).toBe(link.id);
  }, 30000);

  it("checks the paired menu even after a successful write and keeps a working chat link while Telegram shows commands", async () => {
    const { telegram, botId } = fixture;
    const config = await rpc("telegramClient/get", { botId });
    const refresh = () =>
      rpc("telegramClient/update", {
        botId,
        clientId: config!.id,
        action: { kind: "refresh" },
      });
    telegram.menuUnavailable = true;
    expect((await refresh())?.issue).toBe("menu");
    const start = telegram.requests.length;
    telegram.add({ message: dm("/app", 899) });
    await received();
    const link = telegram.requests
      .slice(start)
      .flatMap((r) => r.reply_markup?.inline_keyboard?.flat() ?? [])
      .map((b) => b.web_app?.url)
      .find((url) => url && new URL(url).searchParams.get("open") === "chat");
    expect(new URL(link!).searchParams.get("client")).toBe(config!.id);
    telegram.menuUnavailable = false;
    expect((await refresh())?.issue).toBeNull();
  });

  it("keeps quick taps on a multi-select question together and commits the selected labels once", async () => {
    const { telegram, app, botId } = fixture;
    const job = await rpc("threads/send", {
      botId,
      text: "tappable choices",
      clientNonce: "multi-from-web",
    });
    const state = async () =>
      (await rpc("threads/get", { botId })).messages.find(
        (m) => m.runId === job.runId && m.blocks.some((b) => b.kind === "ask"),
      );
    const original = await vi.waitFor(async () => {
      const m = await state();
      expect(m).toBeDefined();
      return m!;
    }, wait);
    await asSystem(app.prisma).message.update({
      where: { id: original.id },
      data: {
        blocks: original.blocks.map((b) => (b.kind === "ask" ? { ...b, multiple: true } : b)),
      },
    });
    const card = () =>
      telegram.requests.findLast((r) =>
        r.reply_markup?.inline_keyboard?.flat().some((k) => k.text.includes("Berlin")),
      );
    let clicks = 0;
    const press = (prompt: (typeof telegram.requests)[number], label: string) => {
      const key = prompt.reply_markup!.inline_keyboard.flat().find((k) => k.text.includes(label));
      expect(key?.callback_data).toBeTruthy();
      telegram.add({
        callback_query: {
          id: `multi-${++clicks}`,
          from: user(owner),
          data: key!.callback_data,
          message: dm("review", prompt.message_id),
        },
      });
    };
    const review = async () => {
      telegram.add({ message: dm("/status", 905 + clicks) });
      await received();
      press(
        telegram.requests.findLast((r) =>
          r.reply_markup?.inline_keyboard?.flat().some((k) => k.text.includes("Review")),
        )!,
        "Review",
      );
      await received();
      return card()!;
    };
    const initial = await review();
    press(initial, "Berlin");
    press(initial, "Seoul");
    await received();
    const selection = card()!;
    const checked = selection
      .reply_markup!.inline_keyboard.flat()
      .filter((k) => k.text.startsWith("✓"));
    expect(checked.map((b) => b.text)).toEqual(["✓ Berlin", "✓ Seoul"]);
    press(selection, "Toronto");
    press(selection, "Submit");
    await received();
    expect((await state())?.blocks.find((b) => b.kind === "ask")?.status).toBe("pending");
    const reopened = await review();
    expect(reopened.reply_markup!.inline_keyboard.flat().some((k) => k.text === "✓ Toronto")).toBe(
      true,
    );
    press(reopened, "Toronto");
    await received();
    press(card()!, "Submit");
    await received();
    await vi.waitFor(async () => {
      const ask = (await state())?.blocks.find((b) => b.kind === "ask");
      expect(ask?.selectedIds).toEqual(["choice-1", "choice-2"]);
      const updated = telegram.requests.findLast(
        (r) => r.method === "editMessageText" && r.message_id === initial.message_id,
      );
      expect(updated?.text).toContain("Berlin");
      expect(updated?.text).toContain("Seoul");
      expect(updated?.text).not.toContain("choice-");
      expect(updated?.reply_markup?.inline_keyboard).toEqual([]);
    }, wait);
  });

  it("applies notification preferences to the existing receiver without taking out a new lease or re-registering its menu", async () => {
    const { telegram, botId } = fixture;
    const menuChanges = () =>
      telegram.requests.filter((r) => r.method === "setChatMenuButton").length;
    const config = await rpc("telegramClient/get", { botId });
    const changes = menuChanges();
    const start = telegram.requests.length;
    await Promise.all(
      [{ muted: true }, { detailed: false }].map((patch) =>
        rpc("telegramClient/update", {
          botId,
          clientId: config!.id,
          action: { kind: "preferences", ...patch },
        }),
      ),
    );
    expect(await rpc("telegramClient/get", { botId })).toMatchObject({
      muted: true,
      detailed: false,
      language: "en",
    });
    telegram.add({ message: dm("/settings", 900) });
    await received();
    const settings = telegram.requests
      .slice(start)
      .find((r) => r.method === "sendMessage" && r.reply_markup?.inline_keyboard?.length);
    expect(settings?.disable_notification).toBe(true);
    expect(menuChanges()).toBe(changes);
  });

  it("offers the retryable failure even when the active list is empty and never retries a newer failure with an old button", async () => {
    const { app, botId, telegram } = fixture;
    const sent = await rpc("threads/send", {
      botId,
      text: "fail this run signed out",
      clientNonce: "telegram-retryable",
    });
    const failed = async () =>
      vi.waitFor(async () => {
        const state = await rpc("threads/get", { botId });
        expect(state.run?.retryable).toBe(true);
        expect(state.activeRuns).toEqual([]);
        return state.run!.id;
      }, wait);
    expect(await failed()).toBe(sent.runId);
    const reason = normalizeRunError((await rpc("threads/get", { botId })).run!.error!).summary;
    await vi.waitFor(
      () =>
        expect(telegram.requests).toContainEqual(
          expect.objectContaining({ text: `Task failed\n\n${reason}` }),
        ),
      wait,
    );
    const start = telegram.requests.length;
    telegram.add({ message: dm("/status", 820) });
    await received();
    const card = telegram.requests
      .slice(start)
      .find(
        (r) =>
          r.method === "sendMessage" &&
          r.reply_markup?.inline_keyboard?.flat().some((b) => b.text === "Refresh"),
      );
    expect(card?.text).toContain(reason);
    const data = card?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
    expect(data).toBeTruthy();
    const retry = (id: string) =>
      telegram.add({
        callback_query: { id, from: user(owner), data, message: dm("status", card!.message_id) },
      });
    retry("first-retry");
    await received();
    const next = await failed();
    expect(next).not.toBe(sent.runId);
    retry("old-retry");
    await received();
    expect(await failed()).toBe(next);
    expect(
      await asSystem(app.prisma).run.findUnique({
        where: { id: next },
        select: { retryOfRunId: true },
      }),
    ).toEqual({ retryOfRunId: sent.runId });
  });

  it("keeps one receiver during an overlapping API rollout and hands both directions to the survivor", async () => {
    const { botId, telegram } = fixture;
    await vi.waitFor(() => expect(telegram.receiving).toBe(1), wait);
    const old = await fixture.startReplica();
    const replies = (value: string) =>
      telegram.requests.filter((r) => r.method === "sendMessage" && r.text?.includes(value));
    try {
      await rpc("threads/send", {
        botId,
        text: "web through the new API",
        clientNonce: "telegram-multi-api",
      });
      await vi.waitFor(() => expect(replies("web through the new API")).toHaveLength(2), wait);
      expect(telegram.peakReceivers).toBe(1);
    } finally {
      await old.stop();
    }
    telegram.add({ message: dm("phone after handover", 830) });
    await received();
    await vi.waitFor(() => expect(replies("phone after handover")).toHaveLength(1), wait);
    const snapshot = await rpc("threads/get", { botId });
    const turns = snapshot.messages.filter(
      (m) =>
        m.role === "user" &&
        m.blocks.some((b) => b.kind === "text" && b.text === "phone after handover"),
    );
    expect(turns).toHaveLength(1);
    expect(replies("web through the new API")).toHaveLength(2);
    expect(telegram.peakReceivers).toBe(1);
  }, 35000);

  it("only publishes a profile on request and converts illustrated avatars to real JPEG uploads", async () => {
    const { telegram, botId } = fixture;
    const changes = () =>
      telegram.requests
        .map((r) => r.method)
        .filter((m) => m === "setMyName" || m === "setMyProfilePhoto");
    expect(changes()).toEqual([]);
    const client = await rpc("telegramClient/get", { botId });
    await rpc("telegramClient/update", {
      botId,
      clientId: client!.id,
      action: { kind: "profile" },
    });
    expect(changes()).toEqual(["setMyName", "setMyProfilePhoto"]);
    const image = telegram.uploads.find((r) => r.method === "setMyProfilePhoto");
    expect(image?.bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(image?.bytes.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });
});
