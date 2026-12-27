import type { TelegramApi } from "@rakazo/adapters/telegram-client";
import type { Connection } from "./connections.js";
import { label } from "./session.js";

export const menu = [
  ["menu", "打开快捷菜单", "Quick menu"],
  ["status", "查看进度和待处理请求", "Progress and pending requests"],
  ["stop", "停止当前任务", "Stop the current task"],
  ["retry", "重试失败的回复", "Retry a failed reply"],
  ["model", "切换模型", "Switch models"],
  ["thinking", "调整思考强度", "Change thinking level"],
  ["tasks", "管理定时任务", "Manage routines"],
  ["files", "查找和下载文件", "Find and download files"],
  ["history", "浏览最近消息", "Recent messages"],
  ["search", "搜索本会话", "Search this chat"],
  ["app", "打开收件箱、工具和应用", "Inbox, tools and apps"],
  ["bots", "切换到其他助手的私聊", "Open another bot"],
  ["groups", "连接和管理私人群", "Link and manage private groups"],
  ["computer", "打开助手电脑", "Open the bot’s computer"],
  ["pins", "查看置顶消息", "Show pinned messages"],
  ["pin", "引用消息以置顶或取消", "Reply to pin or unpin"],
  ["react", "引用消息用表情回应", "Reply with a reaction"],
  ["listen", "朗读引用的回复", "Read a reply aloud"],
  ["read", "同步已读进度", "Mark delivered messages read"],
  ["unread", "标为未读", "Mark unread"],
  ["alerts", "跨设备置顶、静音或暂缓提醒", "Pin, mute or snooze across devices"],
  ["settings", "设置 Telegram 通知和语音", "Telegram notifications and voice"],
  ["export", "导出当前会话为 Markdown 文件", "Export this chat as Markdown"],
  ["help", "使用帮助", "Help"],
] as const;

export function miniAppUrl(origin: string, clientId: string, destination = "chat") {
  const url = new URL(origin);
  if (url.protocol !== "https:") return undefined;
  url.pathname = "/telegram";
  url.search = new URLSearchParams({ client: clientId, open: destination }).toString();
  return url.href;
}

export async function setPrivateMenu(
  api: TelegramApi,
  client: Connection,
  origin: string,
  verify = false,
) {
  const chatId = client.ownerId;
  if (!chatId) return;
  const url = miniAppUrl(origin, client.id);
  await Promise.all([
    api.call("setMyCommands", {
      scope: { type: "chat", chat_id: chatId },
      commands: menu.map(([command, zh, en]) => ({ command, description: label(client, zh, en) })),
    }),
    api.call("setChatMenuButton", {
      chat_id: chatId,
      menu_button: url
        ? { type: "web_app", text: label(client, "打开应用", "Open app"), web_app: { url } }
        : { type: "commands" },
    }),
  ]);
  if (!verify) return;
  // A successful write does not guarantee that Telegram applied the new button.
  const current = await api.call("getChatMenuButton", { chat_id: chatId });
  if (
    url ? current.type !== "web_app" || current.web_app?.url !== url : current.type !== "commands"
  )
    throw new Error("Telegram did not apply the private menu button");
}

export async function resetPrivateMenu(api: TelegramApi, chatId: string) {
  await Promise.all([
    api.call("deleteMyCommands", { scope: { type: "chat", chat_id: chatId } }),
    api.call("setChatMenuButton", { chat_id: chatId, menu_button: { type: "default" } }),
  ]);
}
