import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import { formatFileSize } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import type { Action } from "./cards.js";
import { button, openButton, remember, showCard } from "./cards.js";
import { fileUnavailable, sendFile } from "./media.js";
import { back, pageOf } from "./menus.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

export async function files(chat: Chat, action: Action, edit?: number) {
  const { t, rpc, route, client } = chat;
  const madeByBots = action.command === "botFiles";
  const page = await rpc.artifacts.listSpace({
    botId: route.groupId ? undefined : client.botId,
    groupId: route.groupId,
    limit: 8,
    cursor: action.value,
    madeByBots,
  });
  const rows = page.items.map((f) => {
    const detail =
      f.versionCount > 1
        ? t(`${f.versionCount} 个版本`, `${f.versionCount} versions`)
        : formatFileSize(f.size);
    const title = `${compact(f.name, 40)} · ${detail}`;
    // List entries are family ids. Resolve the exact version before downloading.
    return [
      f.versionCount > 1 || f.version > 1
        ? button(title, "versions", { id: f.id })
        : button(title, "file", { id: f.id, size: f.size }),
    ];
  });
  const scope = route.groupId ? t("群文件", "Group files") : t("会话文件", "Chat files");
  return showCard(
    chat,
    {
      text: rows.length
        ? madeByBots
          ? t("助手发来的文件", "Files from bots")
          : scope
        : t("这里还没有文件。", "No files here yet."),
      rows: [
        ...rows,
        [
          ...(action.value ? [button(t("回到最新", "Latest"), action.command)] : []),
          ...(page.nextCursor
            ? [button(t("下一页 ›", "Next ›"), action.command, { value: page.nextCursor })]
            : []),
        ],
        [
          madeByBots
            ? button(t("包括我的上传", "Include my uploads"), "files")
            : button(t("只看助手发送的", "Only from bots"), "botFiles"),
          ...back(chat),
        ],
        ...(!route.groupId ? [openButton(chat, t("文件库", "All files"), "files")] : []),
      ],
    },
    edit,
  );
}

export async function fileVersions(chat: Chat, action: Action, edit?: number) {
  if (!action.id) throw new IsolationError();
  const { t, route, client } = chat;
  const versions = (await chat.rpc.artifacts.listVersions({ familyId: action.id })).filter((f) =>
    route.groupId ? f.groupId === route.groupId : !f.groupId && f.botId === client.botId,
  );
  if (!versions[0]) throw new IsolationError();
  const rows = versions.map((f, i) => {
    const label = i === 0 ? t("最新", "Latest") : "";
    return [
      button(
        [
          label,
          `v${f.version}`,
          f.name === versions[0]?.name ? "" : compact(f.name, 23),
          formatFileSize(f.size),
        ]
          .filter(Boolean)
          .join(" · "),
        "file",
        { id: f.id, size: f.size },
      ),
    ];
  });
  return showCard(
    chat,
    {
      text: versions[0].name,
      rows: [
        ...pageOf(chat, action, rows),
        openButton(chat, t("查看文件", "Open file"), `artifact:${action.id}`),
        back(chat, "files"),
      ],
    },
    edit,
  );
}

export async function downloadFile(
  chat: Chat,
  id: string,
  size?: number,
  replyTo?: number,
  messageId?: string,
) {
  try {
    const sent = await sendFile(chat, id, { size, replyTo });
    const key = messageId ? `history:${sent.message_id}` : `library:${sent.message_id}:${id}`;
    await remember(chat, key, sent.message_id, messageId);
  } catch (error) {
    if (!(error instanceof TelegramRequestError) || error.kind === "blocked") throw error;
    await fileUnavailable(chat, error.kind === "tooLarge", false, id);
  }
}

/** Library downloads have no original message to quote. Reattach that exact version. */
export async function quotedFile(chat: Chat, telegramId: number) {
  const prefix = `library:${telegramId}:`;
  const row = await chat.deps.prisma.telegramReceipt.findFirst({
    where: { routeId: chat.route.id, telegramId, key: { startsWith: prefix } },
    select: { key: true },
  });
  return row?.key.slice(prefix.length);
}
