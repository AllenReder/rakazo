import { readJsonColumn } from "@rakazo/db";
import * as z from "zod";
import { digest } from "./connections.js";
import type { Chat } from "./session.js";

const picks = z.array(z.string()).max(4);

function key(chat: Chat, messageId: string) {
  return {
    id: `picks-${digest(JSON.stringify([chat.client.id, chat.route.id, messageId]))}`,
    clientId: chat.client.id,
    chatId: chat.route.chatId,
  };
}

/** Rapid taps can reference the same old keyboard. Keep just the option IDs so
 * a tap edits the current selection and reopening /status retains it. */
export async function selectedOptions(chat: Chat, messageId: string) {
  const where = key(chat, messageId);
  const row = await chat.deps.prisma.telegramAction.findUnique({
    where: { ...where, expiresAt: { gt: new Date() } },
    select: { payload: true },
  });
  return row
    ? readJsonColumn(
        picks,
        row.payload,
        { table: "telegram_actions", column: "payload", id: where.id },
        "reject",
      )
    : [];
}

export async function saveOptions(chat: Chat, messageId: string, selected: string[]) {
  const where = key(chat, messageId);
  const request = { payload: selected, expiresAt: new Date(Date.now() + 7 * 86400_000) };
  await chat.deps.prisma.telegramAction.upsert({
    where: { id: where.id },
    create: { ...where, ...request },
    update: request,
  });
}
