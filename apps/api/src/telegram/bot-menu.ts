import type { TelegramApi } from "@rakazo/adapters/telegram-client";
import type { Connection } from "./connections.js";
import { label } from "./session.js";

export const menu = [
  ["menu", "打开快捷菜单", "Quick menu"],
  ["status", "查看进度或停止任务", "View progress or stop work"],
  ["model", "模型与思考强度", "Model and thinking"],
  ["tasks", "定时任务", "Routines"],
  ["files", "最近文件", "Recent files"],
  ["history", "历史和置顶消息", "History and pins"],
  ["search", "搜索会话", "Search this chat"],
  ["stop", "停止当前任务", "Stop the current task"],
  ["retry", "重试失败的回复", "Retry a failed reply"],
  ["app", "收件箱、工具与应用", "Inbox, tools and apps"],
  ["settings", "通知、语音和群聊", "Notifications, voice and groups"],
  ["help", "使用帮助", "Help"],
] as const;

export function miniAppUrl(origin: string, clientId: string, destination = "chat") {
  const url = new URL(origin);
  if (url.protocol !== "https:") return undefined;
  url.pathname = "/telegram";
  url.search = new URLSearchParams({ client: clientId, open: destination }).toString();
  return url.href;
}

export async function setPrivateMenu(api: TelegramApi, client: Connection, origin: string) {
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
}

export async function resetPrivateMenu(api: TelegramApi, chatId: string) {
  await Promise.all([
    api.call("deleteMyCommands", { scope: { type: "chat", chat_id: chatId } }),
    api.call("setChatMenuButton", { chat_id: chatId, menu_button: { type: "default" } }),
  ]);
}
