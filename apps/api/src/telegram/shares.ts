import type { TelegramMessage } from "@rakazo/adapters/telegram-client";
import type { Action } from "./cards.js";
import { button, deliverCard, isConnectionOwner, showCard } from "./cards.js";
import { digest } from "./connections.js";
import type { Chat } from "./session.js";

function line(value?: string) {
  return value?.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
}

// Accept only the fields shown on the shared card. vCards may include private
// notes and unrelated numbers. An edited live location is not a new request.
function fields(message: TelegramMessage) {
  const { contact, venue, location } = message;
  if (contact) {
    const name = [line(contact.first_name), line(contact.last_name)].filter(Boolean).join(" ");
    return [name, line(contact.phone_number)].filter(Boolean).join("\n");
  }
  const point = venue?.location ?? location;
  if (!point || point.live_period || location?.live_period) return;
  const { latitude, longitude } = point;
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return;
  return [line(venue?.title), line(venue?.address), `${latitude}, ${longitude}`]
    .filter(Boolean)
    .join("\n");
}

function fingerprint(chat: Chat, original: TelegramMessage, text: string) {
  return digest(JSON.stringify([chat.route.id, original.message_id, original.date, text]));
}

export async function offerShare(chat: Chat, message: TelegramMessage, reply?: string) {
  const { t } = chat;
  const text = fields(message);
  const key = `share:${message.message_id}`;
  if (!text)
    return deliverCard(chat, key, {
      text: t(
        "请发送一个固定位置。实时位置不会同步。",
        "Send a fixed point. Live location isn't synced.",
      ),
      replyTo: message.message_id,
      silent: true,
    });
  const value = fingerprint(chat, message, text);
  return deliverCard(chat, key, {
    text: message.contact
      ? t(
          "把姓名和电话发到 Rakazo 会话？",
          "Share the name and phone number with this Rakazo chat?",
        )
      : message.venue
        ? t(
            "把地点名称、地址和坐标发到 Rakazo 会话？",
            "Share the place, address and coordinates with this Rakazo chat?",
          )
        : t("把位置坐标发到 Rakazo 会话？", "Share these coordinates with this Rakazo chat?"),
    rows: [
      [
        button(t("发送", "Share"), "share", { id: reply, value }, "primary"),
        button(t("取消", "Cancel"), "cancelShare"),
      ],
    ],
    replyTo: message.message_id,
    silent: true,
    protect: true,
  });
}

/** Read the content back from Telegram only after consent. The pending button
 * stores a fingerprint so a different or edited card cannot be substituted. */
export async function confirmedShare(
  chat: Chat,
  action: Action,
  prompt: TelegramMessage,
): Promise<TelegramMessage | undefined> {
  const replace = (zh: string, en: string) =>
    showCard(chat, { text: chat.t(zh, en), silent: true }, prompt.message_id);
  if (action.command === "cancelShare") {
    await replace("已取消。", "Cancelled.");
    return;
  }
  const original = prompt.reply_to_message;
  const text = original && fields(original);
  if (
    !original ||
    !text ||
    !isConnectionOwner(chat.client, original.from) ||
    String(original.chat.id) !== chat.route.chatId ||
    original.sender_chat ||
    original.business_connection_id ||
    fingerprint(chat, original, text) !== action.value
  ) {
    await replace(
      "原消息已变化或不可用。请重新分享。",
      "The original changed or is unavailable. Share it again.",
    );
    return;
  }
  await replace("已确认分享。", "Sharing confirmed.");
  const { message_id, chat: source, date, from } = original;
  return { message_id, chat: source, date, from, text };
}
