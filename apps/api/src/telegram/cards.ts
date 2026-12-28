import { randomUUID } from "node:crypto";
import type { TelegramButton, TelegramKeyboard } from "@rakazo/adapters/telegram-client";
import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import { readJsonColumn } from "@rakazo/db";
import * as z from "zod";
import { miniAppUrl } from "./bot-menu.js";
import type { Connection } from "./connections.js";
import { digest } from "./connections.js";
import type { Chat, Receiver } from "./session.js";
import { compact } from "./session.js";

const actionSchema = z.object({
  command: z.enum([
    "home",
    "app",
    "bots",
    "status",
    "review",
    "tasks",
    "files",
    "botFiles",
    "versions",
    "history",
    "settings",
    "alerts",
    "muteChat",
    "pinChat",
    "snooze",
    "groups",
    "pickGroup",
    "linkedGroup",
    "model",
    "thinking",
    "help",
    "run",
    "routine",
    "toggleRoutine",
    "stopRoutine",
    "taskHistory",
    "stop",
    "retry",
    "voice",
    "mute",
    "detail",
    "splitReplies",
    "language",
    "answer",
    "focus",
    "dismissFocus",
    "read",
    "unread",
    "toggle",
    "submit",
    "decline",
    "declineCall",
    "chooseModel",
    "chooseEffort",
    "listen",
    "file",
    "unbind",
    "confirmBind",
    "createGroup",
    "confirmUnbind",
    "pin",
    "pins",
    "progress",
    "export",
    "chat",
    "react",
    "emoji",
    "attachment",
    "computer",
    "search",
    "question",
    "correct",
    "skipEdit",
    "share",
    "cancelShare",
  ]),
  id: z.string().optional(),
  value: z.string().optional(),
  run: z.string().optional(),
  version: z.string().optional(),
  selected: z.array(z.string()).optional(),
  page: z.number().int().nonnegative().optional(),
  size: z.number().int().nonnegative().optional(),
});
const buttonPayload = z.object({
  routeId: z.string(),
  actions: z.array(actionSchema),
  links: z.array(z.string()).default([]),
});
export type Action = z.infer<typeof actionSchema>;
export type Command = Action["command"];
const isOneTimeAction = (a: Action) =>
  [
    "confirmBind",
    "createGroup",
    "confirmUnbind",
    "correct",
    "skipEdit",
    "share",
    "cancelShare",
    "emoji",
  ].includes(a.command);
export type Button = TelegramButton & { action?: Action; privateTarget?: string };
export type Card = {
  text: string;
  rows?: Button[][];
  markdown?: boolean;
  rich?: boolean;
  plain?: string;
  silent?: boolean;
  replyTo?: number;
  protect?: boolean;
};
export function button(
  text: string,
  command: Command,
  args: Omit<Action, "command"> = {},
  style?: TelegramButton["style"],
): Button {
  return { text: compact(text, 58), action: { command, ...args }, ...(style ? { style } : {}) };
}

export function openButton(chat: Chat, title: string, destination = "chat"): Button[] {
  const url = miniAppUrl(chat.deps.env.webOrigin, chat.client.id, destination);
  if (!url) return [];
  if (chat.route.groupId) {
    // In groups inline web_app buttons are unavailable. Jump through the paired private bot.
    const group = `group:${chat.route.groupId}`;
    const privateTarget =
      destination === "chat"
        ? group
        : destination.startsWith("message:") || destination.startsWith("page:")
          ? `${group}:${destination}`
          : destination;
    return [{ text: title, privateTarget }];
  }
  return [{ text: title, web_app: { url } }];
}

export async function keyboard(
  receiver: Receiver,
  chatId: string,
  routeId: string,
  rows: Button[][],
): Promise<TelegramKeyboard> {
  const actions = rows.flat().flatMap((b) => (b.action ? [b.action] : []));
  const links = rows.flat().flatMap((b) => (b.privateTarget ? [b.privateTarget] : []));
  const payload = { routeId, actions, links };
  const shortLived = actions.some(isOneTimeAction);
  const id = digest(
    shortLived ? randomUUID() : JSON.stringify([receiver.client.id, chatId, payload]),
  ).slice(0, 26);
  if (actions.length || links.length) {
    const expiresAt = new Date(Date.now() + (shortLived ? 5 * 60_000 : 7 * 86400_000));
    await receiver.deps.prisma.telegramAction.upsert({
      where: { id },
      create: {
        id,
        clientId: receiver.client.id,
        chatId,
        payload,
        expiresAt,
      },
      update: { expiresAt },
    });
  }
  let i = 0;
  let j = 0;
  return rows
    .filter((r) => r.length)
    .map((row) =>
      row.map(({ action, privateTarget, ...b }) =>
        privateTarget
          ? { ...b, url: `https://t.me/${receiver.client.username}?start=rk_${id}_${j++}` }
          : action
            ? { ...b, callback_data: `r.${id}.${i++}` }
            : b,
      ),
    );
}

async function readKeyboard(receiver: Receiver, id: string, chatId?: string) {
  const row = await receiver.deps.prisma.telegramAction.findUnique({
    where: { id, chatId, clientId: receiver.client.id, expiresAt: { gt: new Date() } },
  });
  if (!row) return null;
  const payload = readJsonColumn(
    buttonPayload,
    row.payload,
    { table: "telegram_actions", column: "payload", id: row.id },
    "reject",
  );
  return { payload, row };
}

export async function groupJump(chat: Chat, value: string) {
  const match = /^rk_([A-Za-z0-9_-]{26})_(\d{1,3})$/.exec(value);
  if (!match || chat.route.groupId) return null;
  const data = await readKeyboard(chat.receiver, match[1]!);
  const target = data?.payload.links[Number(match[2])];
  if (!data || !target) return null;
  const route = await chat.deps.prisma.telegramRoute.findFirst({
    where: {
      id: data.payload.routeId,
      chatId: data.row.chatId,
      clientIds: { has: chat.client.id },
      paused: false,
      groupId: { not: null },
    },
  });
  return route ? { target, route } : null;
}

export async function readAction(receiver: Receiver, chatId: string, data: string | undefined) {
  const match = /^r\.([A-Za-z0-9_-]{26})\.(\d{1,3})$/.exec(data ?? "");
  if (!match) return null;
  const current = await readKeyboard(receiver, match[1]!, chatId);
  if (!current) return null;
  const { payload, row } = current;
  const action = payload.actions[Number(match[2])];
  if (!action) return null;
  if (isOneTimeAction(action)) {
    const consumed = await receiver.deps.prisma.telegramAction.deleteMany({
      where: { id: row.id, clientId: receiver.client.id, expiresAt: { gt: new Date() } },
    });
    if (!consumed.count) return null;
  }
  return { action, routeId: payload.routeId };
}

export async function showCard(chat: Chat, card: Card, edit?: number): Promise<number> {
  const { api, route, client, receiver } = chat;
  const markup = await keyboard(receiver, route.chatId, route.id, card.rows ?? []);
  const params = {
    chat_id: route.chatId,
    ...(card.rich
      ? { rich_message: { markdown: card.text } }
      : {
          text: compact(card.text, 4096),
          ...(card.markdown ? { parse_mode: "MarkdownV2" } : {}),
          link_preview_options: { is_disabled: true },
        }),
    ...(markup.length || edit ? { reply_markup: { inline_keyboard: markup } } : {}),
  };
  const send = async (value: typeof params) => {
    if (route.groupId) await (await import("./groups.js")).guardGroup(chat);
    if (edit) {
      try {
        return (await api.call("editMessageText", { ...value, message_id: edit })).message_id;
      } catch (error) {
        if (error instanceof TelegramRequestError && error.kind === "unchanged") return edit;
        if (!(error instanceof TelegramRequestError && error.kind === "notFound")) throw error;
      }
    }
    return (
      await api.call(card.rich ? "sendRichMessage" : "sendMessage", {
        ...value,
        disable_notification: card.silent || client.muted || chat.quiet,
        protect_content: card.protect ?? false,
        ...(card.replyTo
          ? { reply_parameters: { message_id: card.replyTo, allow_sending_without_reply: true } }
          : {}),
      })
    ).message_id;
  };
  try {
    return await send(params);
  } catch (error) {
    if (!card.markdown || !(error instanceof TelegramRequestError && error.kind === "rejected"))
      throw error;
    return send({ ...params, text: compact(card.plain ?? card.text, 4096), parse_mode: undefined });
  }
}

export async function receipt(chat: Chat, key: string) {
  return chat.deps.prisma.telegramReceipt.findUnique({
    where: { routeId_key: { routeId: chat.route.id, key } },
  });
}

export async function remember(
  chat: Chat,
  key: string,
  telegramId: number,
  messageId?: string,
  hash?: string,
) {
  const routeId = chat.route.id;
  const state = { telegramId, messageId, digest: hash };
  await chat.deps.prisma.telegramReceipt.upsert({
    where: { routeId_key: { routeId, key } },
    create: { routeId, key, ...state },
    update: state,
  });
}

/** Edits, reconnects and replayed events address the same Telegram message. */
export async function deliverCard(chat: Chat, key: string, card: Card, messageId?: string) {
  const previous = await receipt(chat, key);
  // An edit cannot change how a message arrived, only what it shows.
  const hash = digest(JSON.stringify({ ...card, silent: undefined, replyTo: undefined }));
  if (previous?.telegramId && previous.digest === hash) return previous.telegramId;
  const id = await showCard(chat, card, previous?.telegramId ?? undefined);
  await remember(chat, key, id, messageId, hash);
  return id;
}

export async function linkedMessage(chat: Chat, telegramId: number) {
  return (
    (
      await chat.deps.prisma.telegramReceipt.findFirst({
        where: { routeId: chat.route.id, telegramId, messageId: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { messageId: true },
      })
    )?.messageId ?? undefined
  );
}

export function isConnectionOwner(
  client: Connection,
  user: { is_bot: boolean; id: number } | undefined,
) {
  return Boolean(user && !user.is_bot && client.ownerId === String(user.id));
}
