import type { ClientUpdate, TelegramMessage } from "@rakazo/adapters/telegram-client";
import { TelegramRequestError, telegramText } from "@rakazo/adapters/telegram-client";
import {
  ATTACHMENT_MAX_COUNT,
  SEARCH_QUERY_MAX_LENGTH,
  truncateReplyQuote,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { perform, protectInput, replyToQuestion, stopRun } from "./actions.js";
import { menu, setPrivateMenu } from "./bot-menu.js";
import {
  deliverCard,
  groupJump,
  isConnectionOwner,
  linkedMessage,
  openButton,
  readAction,
  receipt,
  remember,
  showCard,
} from "./cards.js";
import { confirmationCode, digest, settingsChanged } from "./connections.js";
import { applyCorrection, offerCorrection } from "./edits.js";
import { quotedFile } from "./files.js";
import { finishGroupPicker } from "./group-picker.js";
import { groupChat } from "./group-roster.js";
import { groupAllowed, groupMentions, offerGroups, pauseGroup, privateChat } from "./groups.js";
import { fileUnavailable, importMedia, mediaIn } from "./media.js";
import { home, visibleWork } from "./menus.js";
import { asReaction, pickReaction, reactTo } from "./reactions.js";
import { issue } from "./runtime.js";
import type { Chat, Receiver } from "./session.js";
import { compact, isPrivateOwner, label, openChat } from "./session.js";
import { confirmedShare, offerShare } from "./shares.js";

export async function configureBot(receiver: Receiver, verifyMenu = false) {
  const { client, api, signal } = receiver;
  try {
    const chat = await privateChat(receiver);
    if (!chat) return;
    try {
      await setPrivateMenu(api, client, chat.deps.env.webOrigin, verifyMenu);
      if (client.lastError === "menu") await issue(receiver, null);
    } catch {
      if (!signal.aborted) await bestEffort("Telegram menu status", issue(receiver, "menu"));
    }
    if (!(await receipt(chat, "welcome"))) {
      const [bot, work] = await Promise.all([
        chat.rpc.bots.get({ botId: client.botId }),
        visibleWork(chat),
      ]);
      await deliverCard(chat, "welcome", home(chat, bot.name, true, work.pending.length));
    }
  } catch (error) {
    if (!signal.aborted)
      await bestEffort(
        "Telegram welcome status",
        issue(
          receiver,
          error instanceof TelegramRequestError && error.kind === "blocked" ? "blocked" : "menu",
        ),
      );
  }
}

function commandOf(message: TelegramMessage, username: string) {
  const text = message.text ?? "";
  const entity = message.entities?.find((e) => e.offset === 0 && e.type === "bot_command");
  if (!entity) return;
  const [name, at] = text.slice(1, entity.length).split("@");
  if (at && at.toLowerCase() !== username.toLowerCase()) return { name: "other", args: "" };
  return {
    name: name?.toLowerCase() ?? "",
    args: text.slice(entity.length).trim(),
    directed: Boolean(at),
  };
}

async function pair(receiver: Receiver, message: TelegramMessage) {
  const { client, api, deps } = receiver;
  const from = message.from;
  if (!from || from.is_bot || message.chat.type !== "private" || message.chat.id !== from.id)
    return;
  const command = commandOf(message, client.username);
  if (command?.name !== "start") return;
  const ownerId = String(from.id);
  const key = digest(command.args);
  const name =
    compact(
      [from.first_name, from.last_name, from.username ? `@${from.username}` : ""]
        .filter(Boolean)
        .join(" ")
        .replace(/[\p{Cc}\p{Cf}]/gu, ""),
      100,
    ) || "Telegram";
  const updated = await deps.prisma.telegramClient.updateMany({
    where: {
      id: client.id,
      ownerId: null,
      pairDigest: key,
      pairExpiresAt: { gt: new Date() },
      OR: [{ candidateId: null }, { candidateId: ownerId }],
    },
    data: { candidateId: ownerId, candidateName: name },
  });
  if (!updated.count) {
    await api.call("sendMessage", {
      chat_id: ownerId,
      text: label(
        client,
        "请从 Rakazo 的助手设置打开新的配对链接。",
        "Open a new pairing link in the bot’s Rakazo settings.",
      ),
    });
    return;
  }
  await settingsChanged(deps, client.userId);
  const code = confirmationCode(key, ownerId);
  await api.call("sendMessage", {
    chat_id: ownerId,
    protect_content: true,
    text: label(
      client,
      `配对确认码  ${code}\n\n请回到 Rakazo 核对确认码并允许连接。`,
      `Pairing code  ${code}\n\nCheck this code and approve the connection in Rakazo.`,
    ),
  });
}

async function startLink(chat: Chat, value: string) {
  if (value.startsWith("rk_") && !chat.route.groupId) {
    const jump = await groupJump(chat, value);
    if (jump) {
      const source = await openChat(chat.receiver, jump.route);
      if ((await source.stillAuthorized()) && (await groupAllowed(chat.receiver, jump.route))) {
        return showCard(chat, {
          text: chat.t("继续查看这条群聊消息", "Continue from this group message"),
          rows: [openButton(chat, chat.t("打开 Rakazo", "Open Rakazo"), jump.target)],
          protect: true,
        });
      }
    }
    return showCard(chat, {
      text: chat.t("链接已过期或群聊已断开。", "This link expired or the group was disconnected."),
    });
  }
  return perform(chat, { command: "home" }, "");
}

function receivedNonce(routeId: string, message: TelegramMessage) {
  // The same group update reaches several bots with different update IDs.
  return `telegram-${digest(JSON.stringify([routeId, message.chat.id, message.media_group_id ?? message.message_id]))}`;
}

async function incomingMessage(chat: Chat, messages: TelegramMessage[], confirmedReply?: string) {
  const { client, t, rpc, route } = chat;
  const message = messages[0]!;
  const command = commandOf(message, client.username);
  const nonce = receivedNonce(route.id, message);
  const replyId = message.reply_to_message?.message_id;
  const reply = replyId ? await linkedMessage(chat, replyId) : confirmedReply;
  if (command) {
    if (command.name === "other") return;
    if (command.name === "start" || command.name === "menu") return startLink(chat, command.args);
    if (command.name === "read" || command.name === "unread")
      return perform(chat, { command: command.name, id: reply }, nonce);
    if (command.name === "pin" || command.name === "listen" || command.name === "react") {
      if (!reply)
        return showCard(chat, {
          text: t("请引用需要操作的消息。", "Reply to the message you want to use."),
        });
      if (command.name === "react" && replyId) return pickReaction(chat, reply, replyId);
      return perform(chat, { command: command.name, id: reply }, nonce);
    }
    const selected = menu.find(([name]) => name === command.name)?.[0];
    if (selected && selected !== "menu") {
      return perform(
        chat,
        { command: selected, value: command.args.slice(0, SEARCH_QUERY_MAX_LENGTH) },
        nonce,
      );
    }
  }
  if ((await receipt(chat, `in:${nonce}`))?.messageId) return;
  const files = messages.flatMap(mediaIn);
  const library = replyId && !reply ? await quotedFile(chat, replyId) : undefined;
  if (
    files.length + Number(Boolean(library)) >
    (chat.deps.env.maxAttachmentsPerMessage ?? ATTACHMENT_MAX_COUNT)
  ) {
    return showCard(chat, {
      text: t("文件过多，请分批发送。", "Too many files. Send them in smaller batches."),
    });
  }
  if (await protectInput(chat, reply)) return;
  if (message.contact || message.venue || message.location) return offerShare(chat, message, reply);
  const captions = messages.map(telegramText).filter(Boolean);
  const replyText = message.text ?? captions[0];
  if (replyId && !reply && !library && replyText && !files.length) {
    const search = await receipt(chat, `search:${replyId}`);
    if (search) {
      if (Date.now() - search.createdAt.getTime() > 15 * 60_000)
        return showCard(chat, {
          text: t("这次搜索已过期，请重新发送 /search。", "Search expired. Send /search again."),
        });
      return perform(
        chat,
        { command: "search", value: replyText.slice(0, SEARCH_QUERY_MAX_LENGTH) },
        nonce,
      );
    }
  }
  if (reply && !files.length && replyText) {
    const emoji = !message.quote && asReaction(replyText);
    if (emoji) return reactTo(chat, reply, emoji, nonce, message.message_id);
    await remember(chat, `in:${nonce}`, message.message_id);
    if (await replyToQuestion(chat, reply, replyText)) {
      await remember(chat, `in:${nonce}`, message.message_id, reply);
      return;
    }
  }
  if (files.length)
    void bestEffort(
      "Telegram upload status",
      chat.api.call("sendChatAction", { chat_id: route.chatId, action: "typing" }),
    );
  const media = await importMedia(chat, files, nonce);
  if (library) media.ids.unshift(library);
  const text = [...captions, ...media.transcripts].join("\n\n").trim() || message.sticker?.emoji;
  if (!text && !media.ids.length) {
    return showCard(chat, {
      text: t(
        "这种消息暂时无法读取，请改发文字、照片或文件。",
        "Send this as text, a photo or a document.",
      ),
    });
  }
  await remember(chat, `in:${nonce}`, message.message_id);
  const mentions = await groupMentions(chat, messages);
  const sent = await rpc.threads.send({
    ...chat.target,
    expectedThreadId: route.threadId,
    clientNonce: nonce,
    text,
    replyToMessageId: reply,
    replyQuote:
      reply && message.quote?.text.trim()
        ? truncateReplyQuote(message.quote.text.trim())
        : undefined,
    mentions: mentions?.length ? mentions : undefined,
    artifactIds: media.ids.length ? media.ids : undefined,
    imageHandling: media.ids.length ? "confirm" : undefined,
  });
  const saved = await chat.deps.prisma.message.findUnique({
    where: { threadId_clientNonce: { threadId: route.threadId, clientNonce: nonce } },
    select: { id: true },
  });
  if (saved) {
    await Promise.all(
      messages.map((m, index) =>
        remember(chat, index ? `album:${m.message_id}` : `in:${nonce}`, m.message_id, saved.id),
      ),
    );
  }
  if (media.voice && sent.runId)
    await remember(chat, `voice:${sent.runId}`, message.message_id, saved?.id);
  if (media.transcripts.length)
    await deliverCard(
      chat,
      `transcript:${nonce}`,
      {
        text: compact(media.transcripts.join("\n"), 3800),
        silent: true,
        replyTo: message.message_id,
      },
      saved?.id,
    );
}

async function callback(chat: Chat, query: NonNullable<ClientUpdate["callback_query"]>) {
  const { api, receiver, route, t } = chat;
  const ref = await readAction(receiver, route.chatId, query.data);
  const valid = ref?.routeId === route.id;
  await bestEffort(
    "answer Telegram key",
    api.call("answerCallbackQuery", {
      callback_query_id: query.id,
      ...(!valid
        ? { text: t("按钮已过期，请重新打开菜单。", "This control expired. Reopen the menu.") }
        : {}),
    }),
  );
  if (!ref || !valid || !query.message) return;
  if (ref.action.command === "share" || ref.action.command === "cancelShare") {
    const message = await confirmedShare(chat, ref.action, query.message);
    if (message) await incomingMessage(chat, [message], ref.action.id);
    return;
  }
  if (ref.action.command === "correct" || ref.action.command === "skipEdit") {
    await applyCorrection(chat, ref.action, query.message);
    return;
  }
  const key =
    ref.action.command === "run"
      ? JSON.stringify([route.id, query.message.message_id, query.data])
      : query.id;
  await perform(chat, ref.action, `telegram-action-${digest(key)}`, query.message.message_id);
}

export async function receiveUpdates(receiver: Receiver, batch: ClientUpdate[]) {
  const first = batch[0];
  if (!first) return;
  const { client, deps } = receiver;
  if (!client.ownerId) {
    if (first.message) await pair(receiver, first.message);
    return;
  }
  const membership = first.chat_member ?? first.my_chat_member;
  const query = first.callback_query;
  const reaction = first.message_reaction;
  const stopped = first.stopped_message_generation;
  const message = first.message ?? first.edited_message;
  const source =
    query?.message?.chat ?? reaction?.chat ?? message?.chat ?? stopped?.chat ?? membership?.chat;
  if (!source || source.type === "channel") return;
  if (
    !membership &&
    !stopped &&
    !isConnectionOwner(client, query?.from ?? reaction?.user ?? message?.from)
  )
    return;
  if (source.type === "private" && String(source.id) !== client.ownerId) return;
  if (stopped && source.type !== "private") return;
  if (source.type === "private" && first.my_chat_member) {
    const status = first.my_chat_member.new_chat_member?.status;
    if (status === "kicked" || status === "left") await issue(receiver, "blocked");
    if (status === "member" && client.lastError === "blocked") {
      await issue(receiver, null);
      await configureBot(receiver);
    }
    return;
  }
  if (source.type === "private" && client.lastError === "blocked" && message)
    await issue(receiver, null);
  if (message?.sender_chat || message?.business_connection_id) return;
  const command = message && commandOf(message, client.username);
  if (first.edited_message && command) return;
  if (
    message &&
    groupChat(source) &&
    (command?.name === "bind" || (command?.name === "start" && command.args === "rakazo"))
  ) {
    const chat = await privateChat(receiver);
    if (chat) await offerGroups(chat, String(source.id));
    return;
  }
  const route = await deps.prisma.telegramRoute.findFirst({
    where: { chatId: String(source.id), clientIds: { has: client.id }, paused: false },
  });
  if (!route || Boolean(route.groupId) !== groupChat(source)) return;
  if (route.groupId) {
    if (!query && !membership && !command?.directed && route.clientId !== client.id) return;
    if (!(await groupAllowed(receiver, route))) {
      await pauseGroup(receiver, route);
      return;
    }
  }
  if (membership) return;
  const chat = await openChat(receiver, route);
  try {
    if (query) return await callback(chat, query);
    if (
      first.message &&
      !route.groupId &&
      (first.message.chat_shared || command?.name === "cancel")
    )
      return await finishGroupPicker(chat, first.message.chat_shared);
    if (first.edited_message) {
      await offerCorrection(chat, first.edited_message);
      return;
    }
    if (stopped) {
      await stopRun(chat, undefined, stopped.draft_id);
      return;
    }
    if (reaction) {
      const added = reaction.new_reaction.find(
        (r) =>
          r.type === "emoji" &&
          !reaction.old_reaction.some((old) => old.type === "emoji" && old.emoji === r.emoji),
      );
      const emoji = added?.type === "emoji" ? added.emoji : undefined;
      const parsed = asReaction(emoji);
      const messageId = await linkedMessage(chat, reaction.message_id);
      if (parsed && messageId)
        await reactTo(
          chat,
          messageId,
          parsed,
          `native-${client.id}-${first.update_id}`,
          reaction.message_id,
        );
      return;
    }
    if (!message || (!isPrivateOwner(client, message) && !groupChat(source))) return;
    if (
      !message.text &&
      !message.caption &&
      !message.rich_message &&
      !mediaIn(message).length &&
      !message.sticker &&
      !message.contact &&
      !message.location &&
      !message.venue
    )
      return;
    await incomingMessage(
      chat,
      batch.flatMap((item) => item.message ?? []),
    );
  } catch (error) {
    receiver.signal.throwIfAborted();
    if (error instanceof TelegramRequestError) {
      if (error.kind === "tooLarge") {
        await fileUnavailable(chat, true, true);
        return;
      }
      if (error.kind === "blocked") {
        if (route.groupId) await pauseGroup(receiver, route);
        else await issue(receiver, "blocked");
        return;
      }
      if (error.kind === "rejected") return;
      throw error;
    }
    if (!(error instanceof ClientError || error instanceof IsolationError)) {
      getLogger().warn("Telegram interaction refused", { kind: query ? "action" : "message" });
    }
    await showCard(chat, {
      text: query
        ? chat.t(
            "操作未完成，请刷新后重试。",
            "Couldn’t complete this action. Refresh and try again.",
          )
        : chat.t(
            "消息未能发送，请检查会话或模型设置。",
            "Couldn’t send. Check the chat and model settings.",
          ),
      rows: [openButton(chat, chat.t("打开会话", "Open chat"))],
      silent: true,
    });
  }
}
