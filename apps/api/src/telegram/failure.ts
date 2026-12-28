import { normalizeRunError } from "@rakazo/core";
import type { Button } from "./cards.js";
import { button, openButton } from "./cards.js";
import type { Chat } from "./session.js";

/** The cause and its fix, without the provider's raw diagnostics. */
export function runFailure(chat: Chat, error: unknown): { reason: string; fix: Button[] } {
  if (typeof error !== "string" || !error.trim()) return { reason: "", fix: [] };
  const { t, route } = chat;
  const { summary, kind, recovery, resetAt } = normalizeRunError(error);
  const reasons = {
    key: "模型密钥已达到限额。",
    credit: "模型额度已用完。",
    spending: "已达到模型支出限额。",
    rate: "模型请求过于频繁，请稍后再试。",
    auth: "模型提供商拒绝了 API 密钥，请检查连接。",
    access: "当前账号无权使用这个模型。",
    model: "这个模型无法处理请求，请换一个模型。",
    context: "内容超出模型限制，请减少内容或换一个模型。",
    output: "模型没有返回可用的结果。",
  };
  const zh =
    recovery === "signIn"
      ? "模型连接的登录已过期，请重新登录。"
      : recovery === "plan"
        ? "助手电脑的可用时长已用完。"
        : kind
          ? reasons[kind]
          : recovery === "connection"
            ? "还没有可用的模型连接。"
            : "出了点问题，请重试。";
  const minutes = resetAt ? Math.ceil((resetAt - Date.now()) / 60_000) : 0;
  const wait = minutes > 90 ? `${Math.round(minutes / 60)} 小时` : `${minutes} 分钟`;
  return {
    reason: t(
      minutes > 0 ? `${zh}约 ${wait}后恢复。` : zh,
      // The shared summary already names the reset time.
      summary,
    ),
    fix: route.groupId
      ? []
      : recovery === "model"
        ? [button(t("切换模型", "Switch model"), "model")]
        : recovery === "connection" || recovery === "signIn"
          ? openButton(chat, t("管理模型", "Manage models"), "models")
          : [],
  };
}
