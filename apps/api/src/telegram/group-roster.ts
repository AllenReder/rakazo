import type { TelegramApi, TelegramChat } from "@rakazo/adapters/telegram-client";
import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN, GROUP_NAME_MAX_LENGTH } from "@rakazo/contracts";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

export function groupChat(chat: TelegramChat) {
  return chat.type === "group" || chat.type === "supergroup";
}

function inaccessible(error: unknown) {
  return (
    error instanceof TelegramRequestError &&
    ["blocked", "notFound", "rejected", "invalidToken"].includes(error.kind)
  );
}

type Candidate = { id: string; botId: string; telegramBotId: string };

async function participant(api: TelegramApi, chatId: string, telegramId: string) {
  try {
    const record = await api.call("getChatMember", {
      chat_id: chatId,
      user_id: Number(telegramId),
    });
    return String(record.user.id) === telegramId ? record : null;
  } catch (error) {
    if (inaccessible(error)) return null;
    throw error;
  }
}

/** A participant count is meaningful only when every expected identity is present. */
async function verify<T extends Candidate>(
  api: TelegramApi,
  chatId: string,
  ownerId: string,
  coordinatorId: string,
  candidates: T[],
  discovering = false,
) {
  const [info, count, owner] = await Promise.all([
    api.call("getChat", { chat_id: chatId }),
    api.call("getChatMemberCount", { chat_id: chatId }),
    participant(api, chatId, ownerId),
  ]);
  if (
    !groupChat(info) ||
    String(info.id) !== chatId ||
    info.username ||
    info.active_usernames?.length ||
    info.linked_chat_id ||
    owner?.status !== "creator" ||
    owner.user.is_bot ||
    count < GROUP_MEMBER_MIN + 1 ||
    count > GROUP_MEMBER_MAX + 1 ||
    (!discovering && candidates.length !== count - 1) ||
    candidates.length < count - 1
  )
    return null;
  const checked = await Promise.all(
    candidates.map(async (client) => ({
      client,
      record: await participant(api, chatId, client.telegramBotId),
    })),
  );
  const bots = checked.flatMap(({ client, record }) =>
    record?.user.is_bot && (record.status === "administrator" || record.status === "member")
      ? [client]
      : [],
  );
  const coordinator = checked.find(({ client }) => client.id === coordinatorId)?.record;
  if (!coordinator || bots.length !== count - 1 || !bots.some((b) => b.id === coordinatorId))
    return null;
  if (
    coordinator.status !== "administrator" &&
    !(await api.call("getMe")).can_read_all_group_messages
  )
    return null;
  return { bots, name: compact(info.title?.trim() ?? "", GROUP_NAME_MAX_LENGTH) };
}

export async function verifyRoster(
  api: TelegramApi,
  chatId: string,
  ownerId: string,
  coordinatorId: string,
  bots: Candidate[],
) {
  try {
    return Boolean(await verify(api, chatId, ownerId, coordinatorId, bots));
  } catch (error) {
    if (inaccessible(error)) return false;
    throw error;
  }
}

/** The owner asked to pair a room. Discover only bots paired to that owner in this space. */
export async function discoverGroup(chat: Chat, chatId: string) {
  const { api, actor, client, deps } = chat;
  if (!client.ownerId || chat.route.groupId) return null;
  const candidates = await deps.prisma.telegramClient.findMany({
    where: {
      userId: actor.userId,
      ownerId: client.ownerId,
      bot: { archivedAt: null, userId: actor.userId, spaceId: actor.spaceId },
    },
    select: { id: true, botId: true, telegramBotId: true, bot: { select: { name: true } } },
    orderBy: { id: "asc" },
  });
  try {
    return await verify(api, chatId, client.ownerId, client.id, candidates, true);
  } catch (error) {
    if (inaccessible(error)) return null;
    throw error;
  }
}
