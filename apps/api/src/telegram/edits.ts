import type { TelegramMessage } from "@rakazo/adapters/telegram-client";
import { telegramText } from "@rakazo/adapters/telegram-client";
import { protectInput } from "./actions.js";
import type { Action } from "./cards.js";
import {
  button,
  deliverCard,
  isConnectionOwner,
  linkedMessage,
  receipt,
  remember,
  showCard,
} from "./cards.js";
import { digest } from "./connections.js";
import { groupMentions } from "./groups.js";
import type { Chat } from "./session.js";

function version(chat: Chat, message: TelegramMessage) {
  return digest(
    JSON.stringify([chat.route.id, message.message_id, message.edit_date, telegramText(message)]),
  );
}

/** Only the fingerprint of an edit is needed until the user confirms a new turn. */
export async function offerCorrection(chat: Chat, message: TelegramMessage) {
  const { t } = chat;
  if (!message.edit_date || !telegramText(message).trim()) return;
  const id = await linkedMessage(chat, message.message_id);
  if (!id) return;
  const value = version(chat, message);
  await remember(chat, `revision:${message.message_id}`, message.message_id, undefined, value);
  return deliverCard(chat, `edit:${message.message_id}`, {
    text: t(
      "原消息已经送达。要把修改后的文字作为补充发给助手吗？",
      "The original was delivered. Send the edited text as a follow-up?",
    ),
    rows: [
      [
        button(t("发送补充", "Send update"), "correct", { id, value }, "primary"),
        button(t("不用", "Skip"), "skipEdit", { id, value }),
      ],
    ],
    replyTo: message.message_id,
    silent: true,
  });
}

export async function applyCorrection(chat: Chat, action: Action, prompt: TelegramMessage) {
  const { t, route, client } = chat;
  const original = prompt.reply_to_message;
  const replace = (zh: string, en: string) =>
    showCard(chat, { text: t(zh, en), silent: true }, prompt.message_id);
  if (original && (await receipt(chat, `revision:${original.message_id}`))?.digest !== action.value)
    return;
  if (action.command === "skipEdit") return replace("已保留原消息。", "Kept the original message.");
  if (
    !original ||
    String(original.chat.id) !== route.chatId ||
    !isConnectionOwner(client, original.from) ||
    original.sender_chat ||
    original.business_connection_id ||
    version(chat, original) !== action.value ||
    !action.id ||
    (await linkedMessage(chat, original.message_id)) !== action.id
  )
    return replace(
      "修改已变化或过期。请直接回复原消息补充。",
      "This edit changed or expired. Reply to the original instead.",
    );
  if (await protectInput(chat, action.id)) return;
  const nonce = `telegram-edit-${action.value}`;
  await remember(chat, `in:${nonce}`, original.message_id);
  const mentions = await groupMentions(chat, [original]);
  await chat.rpc.threads.send({
    ...chat.target,
    expectedThreadId: route.threadId,
    clientNonce: nonce,
    text: telegramText(original),
    replyToMessageId: action.id,
    mentions: mentions?.length ? mentions : undefined,
  });
  await replace("已发送补充。", "Update sent.");
}
