import type { TelegramMessage, TelegramRichBlock, TelegramRichText } from "@chat-adapter/telegram";
import { TelegramAdapter } from "@chat-adapter/telegram";
import { convertEmojiPlaceholders, stringifyMarkdown } from "chat";

// Rich Markdown represents headings, lists, tables, code and formulas natively.
// Never ask Telegram to fetch embedded media. Attachments use the file transport.
export function richMarkdown(text: string) {
  if (text.length <= 3900 && !/^(?:#{1,6}\s|```|~~~|\|.+\||>\s|[-*+]\s|\d+\.\s|\$\$)/m.test(text))
    return;
  if (/!\s*\[|(?:tg|attach|file):\/\//i.test(text)) return;
  const body = convertEmojiPlaceholders(text, "gchat");
  if (body.length > 32768 && (body.length > 65536 || Array.from(body).length > 32768)) return;
  return body;
}

export function draftPreview(text: string) {
  return text.length > 4000 ? `…${text.slice(-3998).replace(/^[\uDC00-\uDFFF]/, "")}` : text;
}

export function readRichText(message: TelegramMessage) {
  // Use the SDK's parser only. A short-lived instance keeps its message cache
  // local to this update, without a credential or a second receiving transport.
  const parser = new TelegramAdapter({
    botToken: () => {
      throw new Error("Offline parser");
    },
    persistThreadHistory: false,
  });
  const parsed = parser.parseMessage({ ...message, reply_to_message: undefined });
  return stringifyMarkdown(parsed.formatted).trim() || parsed.text;
}

/** Target only real mention entities. The same text inside code or a link is not a recipient. */
export function telegramMentions(message: TelegramMessage) {
  const usernames: string[] = [];
  const userIds: string[] = [];
  const body = message.text ?? message.caption ?? "";
  for (const entity of (message.text ? message.entities : message.caption_entities) ?? []) {
    if (entity.type === "mention")
      usernames.push(body.slice(entity.offset + 1, entity.offset + entity.length).toLowerCase());
    else if (entity.type === "text_mention" && entity.user?.is_bot)
      userIds.push(String(entity.user.id));
  }
  function inline(text?: TelegramRichText) {
    if (!text || typeof text === "string") return;
    if (Array.isArray(text)) return text.forEach(inline);
    if (text.type === "mention") usernames.push(text.username.replace(/^@/, "").toLowerCase());
    else if (text.type === "text_mention") {
      if (text.user.is_bot) userIds.push(String(text.user.id));
    } else if ("text" in text && text.type !== "code" && text.type !== "url") inline(text.text);
  }
  function visit(block: TelegramRichBlock) {
    if (block.type === "pre" || block.type === "thinking") return;
    if ("text" in block) inline(block.text);
    if ("blocks" in block) block.blocks.forEach(visit);
    if (block.type === "list") for (const item of block.items) item.blocks.forEach(visit);
    if (block.type === "table") {
      for (const row of block.cells) for (const cell of row) inline(cell.text);
      inline(block.caption);
    } else if ("caption" in block) inline(block.caption?.text);
    if (block.type === "details") inline(block.summary);
  }
  message.rich_message?.blocks.forEach(visit);
  return { usernames, userIds };
}

type Block =
  | TelegramRichBlock
  | { type: "document"; document: NonNullable<TelegramMessage["document"]> };

/** Reuse the same size checks and voice transcription as a standalone attachment. */
export function embeddedMedia(blocks: readonly Block[]): Partial<TelegramMessage>[] {
  const parts: Partial<TelegramMessage>[] = [];
  for (const block of blocks) {
    if (block.type === "list") {
      for (const item of block.items) parts.push(...embeddedMedia(item.blocks));
    } else if ("blocks" in block) parts.push(...embeddedMedia(block.blocks));
    else if (block.type === "voice_note") parts.push({ voice: block.voice_note });
    else if (block.type === "document") parts.push({ document: block.document });
    else if (block.type === "photo") parts.push({ photo: block.photo });
    else if (block.type === "animation") parts.push({ animation: block.animation });
    else if (block.type === "video") parts.push({ video: block.video });
    else if (block.type === "audio") parts.push({ audio: block.audio });
  }
  return parts;
}
