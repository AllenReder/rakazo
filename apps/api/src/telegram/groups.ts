import { advisoryLock } from "@rakazo/adapters";
import type { TelegramChat, TelegramMessage } from "@rakazo/adapters/telegram-client";
import { IsolationError, runAsTenant } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Card } from "./cards.js";
import { button, openButton, showCard } from "./cards.js";
import type { Connection, Route } from "./connections.js";
import { clientApi, digest, settingsChanged } from "./connections.js";
import { discoverGroup, groupChat, verifyRoster } from "./group-roster.js";
import type { Chat, Receiver } from "./session.js";
import { authorizedActor, openChat } from "./session.js";

async function members(receiver: Receiver, groupId: string) {
  const { client, deps } = receiver;
  const actor = await authorizedActor(receiver);
  const group = await runAsTenant(actor, () =>
    deps.prisma.chatGroup.findFirst({
      where: { id: groupId, spaceId: actor.spaceId, archivedAt: null },
      select: {
        name: true,
        thread: { select: { id: true } },
        members: { select: { botId: true } },
      },
    }),
  );
  if (!group?.thread || !group.members.some((m) => m.botId === client.botId)) return null;
  const clients = await deps.prisma.telegramClient.findMany({
    where: {
      userId: client.userId,
      ownerId: client.ownerId,
      botId: { in: group.members.map((m) => m.botId) },
      bot: { archivedAt: null, spaceId: actor.spaceId, userId: actor.userId },
    },
  });
  if (clients.length !== group.members.length || clients.length < 2) return null;
  return { clients, group, threadId: group.thread.id };
}

export async function groupAllowed(receiver: Receiver, route: Route) {
  if (!route.groupId) return true;
  const current = await members(receiver, route.groupId);
  if (
    !current ||
    current.threadId !== route.threadId ||
    route.clientIds.length !== current.clients.length ||
    !current.clients.every((c) => route.clientIds.includes(c.id))
  )
    return false;
  const lead = current.clients.find((c) => c.id === route.clientId);
  if (!lead) return false;
  // Only the designated receiver needs permission to inspect the other participants.
  const api =
    lead.id === receiver.client.id
      ? receiver.api
      : await clientApi(receiver.deps, lead, receiver.signal);
  return Boolean(
    await verifyRoster(
      api,
      route.chatId,
      receiver.client.ownerId!,
      route.clientId,
      current.clients,
    ),
  );
}

export async function pauseGroup(receiver: Receiver, route: Route) {
  if (!route.groupId) return;
  const { deps, client } = receiver;
  const result = await deps.prisma.telegramRoute.updateMany({
    where: { id: route.id, paused: false },
    data: { paused: true },
  });
  if (!result.count) return;
  const direct = await privateChat(receiver);
  if (direct)
    await bestEffort(
      "notify Telegram owner about group suspension",
      showCard(direct, {
        text: direct.t(
          "群成员或访问权限有变，已暂停同步。确认群内只有你和已配对的助手后，在群里发送 /bind 重新连接。",
          "Group sync paused after a membership or access change. Check that only you and your paired bots are present, then send /bind in the group.",
        ),
        rows: [openButton(direct, direct.t("助手设置", "Bot settings"), "bot")],
      }),
    );
  await settingsChanged(deps, client.userId, true);
}

/** Recheck at the last handoff, after any file download, preview delay or long rendering. */
export async function guardGroup(chat: Chat) {
  if (!chat.route.groupId) return;
  if (!(await chat.stillAuthorized())) throw new IsolationError();
  if (!(await groupAllowed(chat.receiver, chat.route))) {
    await pauseGroup(chat.receiver, chat.route);
    throw new IsolationError();
  }
}

export async function privateChat(receiver: Receiver) {
  const route = await receiver.deps.prisma.telegramRoute.findFirst({
    where: { clientId: receiver.client.id, groupId: null },
  });
  return route ? openChat(receiver, route) : null;
}

function roomFingerprint(room: { name: string; bots: { id: string }[] }) {
  return digest(JSON.stringify([room.name, room.bots.map((b) => b.id).sort()]));
}

async function mismatch(chat: Chat, edit?: number) {
  const { t, client } = chat;
  return showCard(
    chat,
    {
      text: t(
        `暂时不能连接这个群。请确认你是群主，群内只有你和 2–10 个已配对的助手。将我设为管理员，然后在群里发送 /bind@${client.username}。`,
        `Check that you own the private group and it contains only you and 2–10 paired bots. Make me an admin, then send /bind@${client.username} in that group.`,
      ),
      rows: [openButton(chat, t("助手设置", "Bot settings"), "bot")],
    },
    edit,
  );
}

/** Group names, the membership list and the confirmation always stay in the private chat. */
export async function offerGroups(receiver: Receiver, group: TelegramChat) {
  const chat = await privateChat(receiver);
  if (!chat || !groupChat(group)) return;
  const { t } = chat;
  const chatId = String(group.id);
  const room = await discoverGroup(chat, chatId);
  if (!room?.name) return mismatch(chat);
  const ids = new Set(room.bots.map((c) => c.botId));
  const choices = (await chat.rpc.groups.list()).filter(
    (g) => g.members.length === ids.size && g.members.every((m) => ids.has(m.botId)),
  );
  const version = roomFingerprint(room);
  const rows = choices.map((g) => [
    button(g.name, "confirmBind", { id: g.id, value: chatId, version }),
  ]);
  if (!choices.length)
    rows.push([
      button(
        t("新建并连接", "Create and connect"),
        "createGroup",
        { id: version, value: chatId },
        "primary",
      ),
    ]);
  await showCard(chat, {
    text: [
      t(`「${room.name}」`, `“${room.name}”`),
      room.bots.map((b) => b.bot.name).join(" · "),
      choices.length
        ? t(
            "选择要同步的群聊。只同步连接后的新消息。",
            "Choose a chat to sync. Only new messages will be shared.",
          )
        : t(
            "在 Rakazo 新建同名群聊并同步之后的新消息？",
            "Create a matching Rakazo group and sync new messages?",
          ),
    ].join("\n\n"),
    rows,
    protect: true,
  });
}

export async function createGroup(chat: Chat, expected: string, chatId: string, edit?: number) {
  const room = await discoverGroup(chat, chatId);
  if (!room?.name || roomFingerprint(room) !== expected) return mismatch(chat, edit);
  const botIds = room.bots.map((b) => b.botId);
  const existing = (await chat.rpc.groups.list()).find(
    (g) =>
      g.name === room.name &&
      g.members.length === botIds.length &&
      g.members.every((m) => botIds.includes(m.botId)),
  );
  const prior = await chat.deps.prisma.telegramRoute.findFirst({
    where: { chatId },
    select: { id: true, groupId: true },
  });
  if (prior && prior.groupId !== existing?.id) return mismatch(chat, edit);
  const group = existing ?? (await chat.rpc.groups.create({ name: room.name, botIds }));
  return bindGroup(chat, group.id, chatId, expected, edit);
}

export async function bindGroup(
  chat: Chat,
  groupId: string,
  chatId: string,
  expected: string,
  edit?: number,
) {
  const { receiver, client, api, deps, t } = chat;
  if (chat.route.groupId || !client.ownerId) throw new IsolationError();
  const target = await members(receiver, groupId);
  const verified =
    target && (await verifyRoster(api, chatId, client.ownerId, client.id, target.clients));
  if (!target || !verified || roomFingerprint(verified) !== expected) {
    await showCard(
      chat,
      {
        text: t(
          "群成员已变更。请核对后重新连接。",
          "The participants changed. Check them and reconnect.",
        ),
      },
      edit,
    );
    return;
  }
  const head = await chat.rpc.threads.head({ groupId });
  if (head.threadId !== target.threadId) throw new IsolationError();
  const saved = await deps.prisma.$transaction(async (tx) => {
    await advisoryLock(tx, "telegram-group", chatId);
    await advisoryLock(tx, "telegram-group-target", groupId);
    const existing = await tx.telegramRoute.findFirst({ where: { OR: [{ chatId }, { groupId }] } });
    if (
      existing &&
      (existing.groupId !== groupId ||
        existing.chatId !== chatId ||
        !existing.clientIds.includes(client.id))
    )
      return false;
    if (existing && !existing.paused) return true;
    if (existing) await tx.telegramRoute.delete({ where: { id: existing.id } });
    await tx.telegramRoute.create({
      data: {
        ...head,
        clientId: client.id,
        chatId,
        groupId,
        clientIds: target.clients.map((c) => c.id),
      },
    });
    return true;
  });
  await showCard(
    chat,
    {
      text: saved
        ? t(`已连接「${target.group.name}」。`, `Connected “${target.group.name}”.`)
        : t(
            "这个群已有绑定，请先在设置里解除。",
            "This group already has a connection. Disconnect it in settings first.",
          ),
    },
    edit,
  );
  if (saved) await settingsChanged(deps, client.userId, true);
}

export function groupMenu(chat: Chat): Card {
  const { t } = chat;
  return {
    text: t(
      "直接发消息，或用 @用户名、引用回复来点名助手。",
      "Message the group, mention a bot by username or reply to its message.",
    ),
    rows: [
      [button(t("当前任务", "Status"), "status"), button(t("最近消息", "History"), "history")],
      [button(t("搜索群聊", "Search chat"), "search"), button(t("置顶消息", "Pins"), "pins")],
      [button(t("标为已读", "Mark read"), "read"), button(t("标为未读", "Mark unread"), "unread")],
      openButton(chat, t("在 Rakazo 中打开", "Open in Rakazo")),
    ],
  };
}

// Telegram's private message links use an MTProto channel id, never a basic group's chat id.
function supergroupLink(chatId: string, messageId?: number | null) {
  const channel = -Number(chatId) - 1_000_000_000_000;
  if (!messageId || !Number.isSafeInteger(channel) || channel < 1 || channel > 997_852_516_352)
    return;
  return `https://t.me/c/${channel}/${messageId}`;
}

export async function linkedGroupCard(
  chat: Chat,
  groupId: string,
  confirm: boolean,
): Promise<Card> {
  const { client, t, deps } = chat;
  const route = await deps.prisma.telegramRoute.findFirst({
    where: { groupId, clientIds: { has: client.id } },
    include: {
      thread: { select: { group: { select: { name: true } } } },
      receipts: {
        where: { telegramId: { gt: 0 }, messageId: { not: null } },
        orderBy: { telegramId: "desc" },
        select: { telegramId: true },
        take: 1,
      },
    },
  });
  const name = route?.thread.group?.name;
  if (!route || !name || chat.route.groupId) throw new IsolationError();
  if (confirm)
    return {
      text: t(
        `解除「${name}」的同步？已有消息将保留。`,
        `Disconnect “${name}”? Existing messages will stay.`,
      ),
      rows: [
        [
          button(
            t("解除同步", "Disconnect"),
            "confirmUnbind",
            { id: groupId, version: route.id },
            "danger",
          ),
          button(t("取消", "Cancel"), "linkedGroup", { id: groupId }),
        ],
      ],
    };
  const link = !route.paused && supergroupLink(route.chatId, route.receipts[0]?.telegramId);
  return {
    text: route.paused
      ? t(
          `${name} · 已暂停\n\n核对成员和管理员权限后，在群内重新发送 /bind。`,
          `${name} · Paused\n\nCheck members and admin access, then send /bind in the group again.`,
        )
      : name,
    rows: [
      link ? [{ text: t("回到 Telegram 群聊", "Open Telegram group"), url: link }] : [],
      openButton(chat, t("在 Rakazo 中打开", "Open in Rakazo"), `group:${groupId}`),
      [
        button(t("‹ 返回", "‹ Back"), "groups"),
        button(t("解除同步", "Disconnect"), "unbind", { id: groupId }),
      ],
    ],
  };
}

export async function senderFor(chat: Chat, botId: string | undefined) {
  if (!chat.route.groupId || !botId || botId === chat.client.botId) return chat;
  const { client, deps, signal, route, receiver } = chat;
  const sender: Connection | null = await deps.prisma.telegramClient.findFirst({
    where: {
      botId,
      userId: client.userId,
      ownerId: client.ownerId,
      id: { in: route.clientIds },
      bot: { archivedAt: null },
    },
  });
  if (!sender) throw new IsolationError();
  const api = await clientApi(deps, sender, signal);
  return { ...chat, api, client: sender, receiver: { ...receiver, client: sender, api } };
}

export async function groupMentions(chat: Chat, messages: TelegramMessage[]) {
  if (!chat.route.groupId) return undefined;
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const m of messages) {
    const text = m.text ?? m.caption ?? "";
    for (const entity of (m.text ? m.entities : m.caption_entities) ?? []) {
      if (entity.type === "mention")
        names.add(text.slice(entity.offset + 1, entity.offset + entity.length).toLowerCase());
      else if (entity.type === "text_mention" && entity.user?.is_bot)
        ids.add(String(entity.user.id));
    }
  }
  if (!names.size && !ids.size) return undefined;
  const clients = await chat.deps.prisma.telegramClient.findMany({
    where: { id: { in: chat.route.clientIds }, ownerId: chat.client.ownerId },
    select: { botId: true, username: true, telegramBotId: true },
  });
  return clients
    .filter((c) => names.has(c.username.toLowerCase()) || ids.has(c.telegramBotId))
    .map((c) => ({ kind: "bot" as const, id: c.botId }));
}
