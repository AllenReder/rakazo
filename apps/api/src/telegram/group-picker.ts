import { randomInt } from "node:crypto";
import type { TelegramMessage } from "@rakazo/adapters/telegram-client";
import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import { button, showCard } from "./cards.js";
import { offerGroups } from "./groups.js";
import type { Chat } from "./session.js";

function pending(chat: Chat) {
  return {
    id: `choose-group-${chat.route.id}`,
    clientId: chat.client.id,
    chatId: chat.route.chatId,
  };
}

export async function requestGroup(chat: Chat) {
  if (chat.route.groupId) return;
  const { api, client, deps, route, t } = chat;
  const key = pending(chat);
  const requestId = randomInt(1, 2 ** 31);
  const request = { payload: { requestId }, expiresAt: new Date(Date.now() + 5 * 60_000) };
  await deps.prisma.telegramAction.upsert({
    where: { id: key.id },
    create: { ...key, ...request },
    update: request,
  });
  const fallback = t(
    `也可以在私人群里发送 /bind@${client.username}。`,
    `You can also send /bind@${client.username} in the private group.`,
  );
  try {
    await api.call("sendMessage", {
      chat_id: route.chatId,
      text: [
        t(
          "请选择你创建的私人群。群里只能有你和已配对的助手。请先将我设为管理员。",
          "Choose a private group you own with only you and your paired bots. Make me an admin first.",
        ),
        fallback,
        t("发送 /cancel 取消选择。", "Send /cancel to dismiss the picker."),
      ].join("\n\n"),
      disable_notification: true,
      reply_markup: {
        keyboard: [
          [
            {
              text: t("选择私人群", "Choose a private group"),
              request_chat: {
                request_id: requestId,
                chat_is_channel: false,
                chat_has_username: false,
                chat_is_created: true,
                bot_is_member: true,
              },
            },
          ],
        ],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
  } catch (error) {
    if (!(error instanceof TelegramRequestError && error.kind === "rejected")) throw error;
    await deps.prisma.telegramAction.deleteMany({
      where: { ...key, payload: { equals: request.payload } },
    });
    await showCard(chat, { text: fallback, silent: true });
  }
}

/** A picker is scoped to one paired DM. Telegram supplies only a candidate ID;
 * the live roster and the owner's separate confirmation still govern binding. */
export async function finishGroupPicker(chat: Chat, shared?: TelegramMessage["chat_shared"]) {
  if (chat.route.groupId) return;
  if (
    shared &&
    (!Number.isSafeInteger(shared.chat_id) ||
      shared.chat_id >= 0 ||
      !Number.isInteger(shared.request_id))
  )
    return;
  const { api, route, t, deps } = chat;
  const consumed = await deps.prisma.telegramAction.deleteMany({
    where: {
      ...pending(chat),
      ...(shared
        ? {
            expiresAt: { gt: new Date() },
            payload: { equals: { requestId: shared.request_id } },
          }
        : {}),
    },
  });
  if (shared && !consumed.count) {
    await showCard(chat, {
      text: t("这次选择已失效。", "This group selection expired."),
      rows: [[button(t("再选一次", "Choose again"), "pickGroup")]],
      silent: true,
    });
    return;
  }
  const prompt = await api.call("sendMessage", {
    chat_id: route.chatId,
    text: shared
      ? t("正在核对群成员…", "Checking members…")
      : consumed.count
        ? t("已取消选择。", "Group selection cancelled.")
        : t(
            "当前没有在选群。要停止任务，请发 /stop。",
            "No group picker is open. Use /stop to stop a task.",
          ),
    disable_notification: true,
    protect_content: true,
    reply_markup: { remove_keyboard: true },
  });
  if (shared) await offerGroups(chat, String(shared.chat_id), prompt.message_id);
}
