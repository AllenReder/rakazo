import type { ClientUpdate, TelegramMessage } from "@rakazo/adapters/telegram-client";
import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import {
  ATTACHMENT_MAX_COUNT,
  MessageReactionSchema,
  SEARCH_QUERY_MAX_LENGTH,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { perform, protectInput, replyToQuestion, stopRun } from "./actions.js";
import { menu, setPrivateMenu } from "./bot-menu.js";
import type { Command } from "./cards.js";
import {
  deliverCard,
  isConnectionOwner,
  linkedMessage,
  openButton,
  readAction,
  receipt,
  remember,
  showCard,
} from "./cards.js";
import { confirmationCode, digest, settingsChanged } from "./connections.js";
import { groupChat } from "./group-roster.js";
import { groupAllowed, groupMentions, offerGroups, pauseGroup, privateChat } from "./groups.js";
import { fileUnavailable, importMedia, mediaIn } from "./media.js";
import { home } from "./menus.js";
import { issue } from "./runtime.js";
import type { Chat, Receiver } from "./session.js";
import { compact, isPrivateOwner, label, openChat } from "./session.js";
export async function configureBot(receiver: Receiver) {
  const { client, api, signal } = receiver;
  try {
    const chat = await privateChat(receiver);
    if (!chat) return;
    try {
      await setPrivateMenu(api, client, chat.deps.env.webOrigin);
      if (client.lastError === "menu") await issue(receiver, null);
    } catch {
      if (!signal.aborted) await bestEffort("Telegram menu status", issue(receiver, "menu"));
    }
    if (!(await receipt(chat, "welcome"))) {
      const bot = await chat.rpc.bots.get({ botId: client.botId });
      await deliverCard(chat, "welcome", home(chat, bot.name, true));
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
  return { name: name?.toLowerCase() ?? "", args: text.slice(entity.length).trim() };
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
  if (value && value.length <= 64 && !chat.route.groupId) {
    const intent = Buffer.from(value, "base64url").toString();
    if (intent.startsWith("group:")) {
      const group = await chat.deps.prisma.telegramRoute.findUnique({
        where: { id: intent.slice(6), clientIds: { has: chat.client.id }, paused: false },
      });
      if (group?.groupId) {
        const mini = openButton(chat, chat.t("打开群聊", "Open group"), `group:${group.groupId}`);
        return showCard(chat, {
          text: chat.t("在 Rakazo 中继续群聊", "Continue the group chat in Rakazo"),
          rows: [mini],
        });
      }
    }
  }
  return perform(chat, { command: "home" }, "");
}

function receivedNonce(routeId: string, message: TelegramMessage) {
  // The same group update reaches several bots with different update IDs.
  return `telegram-${digest(JSON.stringify([routeId, message.chat.id, message.media_group_id ?? message.message_id]))}`;
}

async function incomingMessage(chat: Chat, messages: TelegramMessage[]) {
  const { client, t, rpc, route } = chat;
  const message = messages[0]!;
  const command = commandOf(message, client.username);
  const nonce = receivedNonce(route.id, message);
  const replyId = message.reply_to_message?.message_id;
  const reply = replyId ? await linkedMessage(chat, replyId) : undefined;
  if (command) {
    if (command.name === "other") return;
    if (command.name === "start" || command.name === "menu") return startLink(chat, command.args);
    if (command.name === "read" || command.name === "unread")
      return perform(chat, { command: command.name, id: reply }, nonce);
    if (command.name === "pin" || command.name === "listen") {
      if (!reply)
        return showCard(chat, {
          text: t("请引用需要操作的消息。", "Reply to the message you want to use."),
        });
      return perform(chat, { command: command.name, id: reply }, nonce);
    }
    if (
      [
        ...menu.map(([name]) => String(name)),
        "pins",
        "groups",
        "computer",
        "thinking",
        "export",
      ].includes(command.name)
    ) {
      return perform(
        chat,
        { command: command.name as Command, value: command.args.slice(0, SEARCH_QUERY_MAX_LENGTH) },
        nonce,
      );
    }
  }
  if ((await receipt(chat, `in:${nonce}`))?.messageId) return;
  if (messages.length > (chat.deps.env.maxAttachmentsPerMessage ?? ATTACHMENT_MAX_COUNT)) {
    return showCard(chat, {
      text: t("文件过多，请分批发送。", "Too many files. Send them in smaller batches."),
    });
  }
  if (await protectInput(chat, reply)) return;
  const captions = messages.map((m) => m.text ?? m.caption ?? "").filter(Boolean);
  if (reply && !mediaIn(message) && message.text) {
    await remember(chat, `in:${nonce}`, message.message_id);
    if (await replyToQuestion(chat, reply, message.text, nonce)) return;
  }
  const media = await importMedia(chat, messages, nonce);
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
  const mentions = await groupMentions(chat, text ?? "");
  const sent = await rpc.threads.send({
    ...chat.target,
    expectedThreadId: route.threadId,
    clientNonce: nonce,
    text,
    replyToMessageId: reply,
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
  await perform(chat, ref.action, `telegram-action-${digest(query.id)}`, query.message.message_id);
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
  const message = first.message;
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
  if (
    message &&
    groupChat(source) &&
    (command?.name === "bind" || (command?.name === "start" && command.args === "rakazo"))
  ) {
    await offerGroups(receiver, source);
    return;
  }
  const route = await deps.prisma.telegramRoute.findFirst({
    where: { chatId: String(source.id), clientIds: { has: client.id }, paused: false },
  });
  if (!route || Boolean(route.groupId) !== groupChat(source)) return;
  if (route.groupId) {
    if (!query && route.clientId !== client.id) return;
    if (!(await groupAllowed(receiver, route))) {
      await pauseGroup(receiver, route);
      return;
    }
  }
  if (membership) return;
  const chat = await openChat(receiver, route);
  try {
    if (query) return await callback(chat, query);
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
      const parsed = MessageReactionSchema.safeParse(
        added?.type === "emoji" ? added.emoji : undefined,
      );
      const messageId = await linkedMessage(chat, reaction.message_id);
      if (parsed.success && messageId) {
        const clientNonce = `telegram-reaction-${client.id}-${first.update_id}`;
        await remember(chat, `reaction:${clientNonce}`, reaction.message_id);
        await chat.rpc.threads.react({
          ...chat.target,
          messageId,
          reaction: parsed.data,
          clientNonce,
        });
      }
      return;
    }
    if (!message || (!isPrivateOwner(client, message) && !groupChat(source))) return;
    if (!message.text && !message.caption && !mediaIn(message) && !message.sticker) return;
    await incomingMessage(
      chat,
      batch.flatMap((item) => item.message ?? []),
    );
  } catch (error) {
    receiver.signal.throwIfAborted();
    if (error instanceof TelegramRequestError) {
      if (error.kind === "tooLarge") {
        await fileUnavailable(chat, true);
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
