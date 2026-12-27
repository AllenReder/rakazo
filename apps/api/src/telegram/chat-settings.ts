import { chatSnoozed, snoozePresetTime } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import type { Action, Card } from "./cards.js";
import { button } from "./cards.js";
import { back } from "./menus.js";
import type { Chat } from "./session.js";

/** Chat preferences are shared with the other clients. Delivery preferences belong to one bot. */
export async function chatSettings(chat: Chat, action: Action): Promise<Card> {
  const { client, rpc, route, t, target } = chat;
  const { command, value } = action;
  const groupId = route.groupId;
  const botId = client.botId;
  if (command === "pinChat") {
    if (groupId) await rpc.groups.update({ groupId, pinned: value === "true" });
    else await rpc.bots.update({ botId, pinned: value === "true" });
  }
  if (command === "muteChat") await rpc.threads.mute({ ...target, muted: value === "true" });
  if (command === "snooze") {
    if (value !== "hour" && value !== "threeHours" && value !== "wake") throw new IsolationError();
    const until = value === "wake" ? null : snoozePresetTime(value, new Date()).toISOString();
    await rpc.threads.snooze({ ...target, until });
  }
  const info = groupId ? await rpc.groups.get({ groupId }) : await rpc.bots.get({ botId });
  if (info.threadId !== route.threadId) throw new IsolationError();
  const snoozed = chatSnoozed(info, Date.now());
  let wake: string | undefined;
  if (snoozed && info.snoozedUntil) {
    const { timezone } = await rpc.me();
    const at = new Intl.DateTimeFormat(client.language === "zh" ? "zh-CN" : "en", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: timezone ?? "UTC",
      timeZoneName: "short",
    }).format(new Date(info.snoozedUntil));
    wake = t(`已暂缓至 ${at}`, `Snoozed until ${at}`);
  }
  return {
    text: [`${info.name} · ${t("所有设备", "All devices")}`, wake].filter(Boolean).join("\n"),
    rows: [
      [
        button(
          info.pinned ? t("取消置顶会话", "Unpin chat") : t("置顶会话", "Pin chat"),
          "pinChat",
          { value: String(!info.pinned) },
        ),
        button(info.muted ? t("恢复通知", "Unmute chat") : t("会话静音", "Mute chat"), "muteChat", {
          value: String(!info.muted),
        }),
      ],
      snoozed
        ? [button(t("结束暂缓", "Unsnooze"), "snooze", { value: "wake" })]
        : [
            button(t("暂缓 1 小时", "Snooze 1 h"), "snooze", { value: "hour" }),
            button(t("暂缓 3 小时", "Snooze 3 h"), "snooze", { value: "threeHours" }),
          ],
      [button(t("标为已读", "Mark read"), "read"), button(t("标为未读", "Mark unread"), "unread")],
      [button(t("刷新", "Refresh"), "alerts"), ...back(chat, groupId ? "home" : "settings")],
    ],
  };
}
