import { TelegramRequestError, telegramParts } from "@rakazo/adapters/telegram-client";
import { IsolationError } from "@rakazo/db";
import type { Action, Button } from "./cards.js";
import { button, openButton, remember, showCard } from "./cards.js";
import { guardGroup } from "./groups.js";
import { fileUnavailable, sendFile } from "./media.js";
import { back, pageOf } from "./menus.js";
import { messageAt, messageSummary } from "./render.js";
import type { Chat } from "./session.js";

export async function history(chat: Chat, action: Action, edit?: number) {
  const { t, rpc, target } = chat;
  if (action.command === "pins") {
    const pins = await rpc.threads.pins(target);
    const rows = pins.map((pin) => [
      button(pin.text.trim() || t("图片", "Photo"), "chat", { id: pin.messageId }),
    ]);
    return showCard(
      chat,
      {
        text: pins.length
          ? t("置顶消息", "Pinned messages")
          : t("还没有置顶消息。", "No pins yet."),
        rows: [...pageOf(chat, action, rows), back(chat, "history")],
      },
      edit,
    );
  }
  const page = await rpc.threads.messages({ ...target, before: action.page });
  if (page.threadId !== chat.route.threadId) throw new IsolationError();
  const lines = page.messages
    .map((m) => ({ text: messageSummary(m), role: m.role, id: m.id, seq: m.seq }))
    .filter((m) => m.text);
  const shown = lines.slice(-7);
  const buttons = shown.map((m) => [
    button((m.role === "user" ? t("你 · ", "You · ") : "") + m.text.replace(/\s+/g, " "), "chat", {
      id: m.id,
    }),
  ]);
  const before = lines.length > shown.length ? shown[0]?.seq : page.olderCursor;
  return showCard(
    chat,
    {
      text: buttons.length
        ? t("最近消息", "Recent messages")
        : t("这里没有可显示的消息。", "No messages to show here."),
      rows: [
        ...buttons,
        [
          ...(before
            ? [button(t("更早的消息", "Earlier messages"), "history", { page: before })]
            : []),
          ...(action.page ? [button(t("回到最新", "Latest"), "history")] : []),
        ],
        [
          button(t("搜索", "Search"), "search"),
          button(t("置顶消息", "Pinned"), "pins"),
          ...back(chat),
        ],
      ],
    },
    edit,
  );
}

export async function search(chat: Chat, query?: string, edit?: number) {
  const { t, rpc, target, route } = chat;
  if (!query) {
    await guardGroup(chat);
    const prompt = await chat.api.call("sendMessage", {
      chat_id: route.chatId,
      text: t("回复这条消息，搜索当前会话。", "Reply to search this chat."),
      reply_markup: {
        force_reply: true,
        input_field_placeholder: t("搜索关键词", "Search terms"),
      },
      disable_notification: true,
    });
    await remember(chat, `search:${prompt.message_id}`, prompt.message_id);
    return;
  }
  const { hits } = await rpc.search.query({
    q: query,
    within: { ...target, expectedThreadId: route.threadId },
  });
  const seen = new Set<string>();
  const buttons: Button[][] = [];
  for (const hit of hits) {
    if (!hit.messageId || seen.has(hit.messageId)) continue;
    seen.add(hit.messageId);
    buttons.push([
      button((hit.snippet || hit.title).replace(/\s+/g, " "), "chat", { id: hit.messageId }),
    ]);
  }
  return showCard(
    chat,
    {
      text: buttons.length
        ? t("搜索结果", "Search results")
        : t("本会话没有匹配的结果。", "No matches in this chat."),
      rows: [
        ...buttons.slice(0, 10),
        [button(t("再搜一次", "New search"), "search"), ...back(chat, "history")],
        openButton(chat, t("搜索全部会话", "Search all chats"), "search"),
      ],
    },
    edit,
  );
}

export async function historyItem(chat: Chat, action: Action, edit?: number) {
  const { id, page, value, command } = action;
  const { rpc, t, target } = chat;
  if (!id) throw new IsolationError();
  const message = await messageAt(chat, id);
  if (!message || message.blocks.some((b) => b.kind === "delivery")) throw new IsolationError();
  const files = message.blocks.filter((block) => block.kind === "file" || block.kind === "image");
  if (command === "attachment") {
    const file = files.find((block) => block.artifactId === value);
    if (!file) throw new IsolationError();
    try {
      const sent = await sendFile(chat, file.artifactId, {
        replyTo: edit,
        size: file.kind === "file" ? file.size : undefined,
      });
      await remember(chat, `history:${sent.message_id}`, sent.message_id, id);
    } catch (error) {
      if (!(error instanceof TelegramRequestError)) throw error;
      await fileUnavailable(chat, error.kind === "tooLarge", false, file.artifactId);
    }
    return;
  }

  const pinned = (await rpc.threads.pins(target)).some((p) => p.messageId === id);
  const text = messageSummary(message) || t("查看消息", "View message");
  const parts = telegramParts(text);
  const index = Math.min(page ?? 0, parts.length - 1);
  const part = parts[index];
  if (!part) throw new IsolationError();
  const pages: Button[] = [];
  if (index > 0) pages.push(button(t("‹ 上一段", "‹ Previous"), "chat", { id, page: index - 1 }));
  if (index + 1 < parts.length)
    pages.push(
      button(
        t(`下一段 · ${index + 2}/${parts.length} ›`, `Next · ${index + 2}/${parts.length} ›`),
        "chat",
        { id, page: index + 1 },
      ),
    );
  const rows: Button[][] = [
    pages,
    ...files.map((f) => [button(`📎 ${f.name}`, "attachment", { id, value: f.artifactId })]),
  ];
  if (message.blocks.some((b) => b.kind === "steps" && b.steps.length))
    rows.push([button(t("执行详情", "Activity"), "progress", { id })]);
  rows.push(
    [
      button(pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin"), "pin", {
        id,
        value: String(!pinned),
        page: index,
      }),
      button(t("表情", "React"), "react", { id }),
      button(t("稍后读", "Mark unread"), "unread", { id }),
    ],
    openButton(chat, t("定位原文", "Open original"), `message:${id}`),
  );
  // Keep the result list in place. All pages of an opened item share one reply target.
  const sent = await showCard(
    chat,
    { text: part.text, plain: part.plain, markdown: Boolean(part.parse_mode), rows, silent: true },
    page === undefined ? undefined : edit,
  );
  await remember(chat, `history:${sent}`, sent, id);
}
