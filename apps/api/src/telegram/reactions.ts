import type { MessageReaction } from "@rakazo/contracts";
import { MESSAGE_REACTIONS, MessageReactionSchema } from "@rakazo/contracts";
import { button, remember, showCard } from "./cards.js";
import { digest } from "./connections.js";
import type { Chat } from "./session.js";

export function asReaction(emoji?: string) {
  return MessageReactionSchema.safeParse(emoji === "❤" ? "❤️" : emoji).data;
}

/** Private chats may not deliver message_reaction. A quoted emoji or a picker tap
 * goes through the same human-reaction endpoint and never sends a second user turn. */
export async function reactTo(
  chat: Chat,
  id: string,
  reaction: MessageReaction,
  nonce: string,
  telegramId: number,
) {
  const clientNonce = `telegram-reaction-${digest(JSON.stringify([chat.route.id, id, nonce]))}`;
  await remember(chat, `reaction:${clientNonce}`, telegramId);
  await chat.rpc.threads.react({ ...chat.target, messageId: id, reaction, clientNonce });
}

export async function pickReaction(chat: Chat, id: string, replyTo: number) {
  const keys = MESSAGE_REACTIONS.map((emoji) => button(emoji, "emoji", { id, value: emoji }));
  const result = await showCard(chat, {
    text: chat.t("选择表情回复", "React to this message"),
    rows: [keys.slice(0, 3), keys.slice(3)],
    silent: true,
    replyTo,
  });
  await remember(chat, `picker:${result}`, result, id);
}
