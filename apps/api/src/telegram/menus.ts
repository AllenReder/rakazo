import { enabledWorkspaceApps } from "@rakazo/contracts";
import {
  answerableAskMessageIds,
  botModelState,
  chatSnoozed,
  formatCompactDuration,
  isRunWaitingOnUser,
  isRunWorking,
  modelOptionKey,
  parseModelOptionKey,
} from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { miniAppUrl } from "./bot-menu.js";
import type { Action, Button, Card, Command } from "./cards.js";
import { button, openButton, showCard } from "./cards.js";
import { runDelivery } from "./delivery.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

export function home(chat: Chat, name: string, welcome = false, waiting = 0): Card {
  const { t } = chat;
  const app = miniAppUrl(chat.deps.env.webOrigin, chat.client.id);
  const rows: Button[][] = [
    [
      button(
        waiting ? t(`待处理 · ${waiting}`, `Review · ${waiting}`) : t("当前任务", "Status"),
        "status",
      ),
      button(t("定时任务", "Routines"), "tasks"),
    ],
    [button(t("最近消息", "History"), "history"), button(t("文件", "Files"), "files")],
    [button(t("模型", "Model"), "model"), button(t("设置", "Settings"), "settings")],
  ];
  if (app)
    rows.unshift([
      { text: t("打开 Rakazo", "Open Rakazo"), web_app: { url: app }, style: "primary" },
    ]);
  rows.push([
    ...(app ? [button(t("更多工具", "More tools"), "app")] : []),
    button(t("使用帮助", "Help"), "help"),
  ]);
  return {
    text: welcome
      ? `${name} · ${t("已连接", "Connected")}\n\n${t("直接发消息、语音或文件，就能接着聊。", "Send a message, voice note or file to continue.")}`
      : name,
    rows,
  };
}

export async function shortcuts(chat: Chat): Promise<Card> {
  const { t } = chat;
  const jump = (target: string, zh: string, en: string) => openButton(chat, t(zh, en), target);
  const enabled = Boolean(miniAppUrl(chat.deps.env.webOrigin, chat.client.id));
  const account = enabled ? await chat.rpc.me() : undefined;
  const names = {
    dashboard: t("概览", "Dashboard"),
    calendar: t("日历", "Calendar"),
    mail: t("邮件", "Mail"),
    collections: t("列表", "Collections"),
  };
  const apps = enabledWorkspaceApps(account?.labs).flatMap(({ id }) =>
    openButton(chat, names[id], id),
  );
  const custom =
    account?.navLinks.flatMap((link) => openButton(chat, link.label, `link:${link.id}`)) ?? [];
  const links = Array.from({ length: Math.ceil(custom.length / 2) }, (_, i) =>
    custom.slice(i * 2, i * 2 + 2),
  );
  return {
    text: enabled
      ? t("Rakazo 快捷入口", "Rakazo shortcuts")
      : t(
          "Mini App 需要 HTTPS 地址。你仍可以使用聊天菜单。",
          "The Mini App needs an HTTPS address. The chat menu is still available.",
        ),
    rows: [
      [...jump("inbox", "收件箱", "Inbox"), ...jump("search", "搜索", "Search")],
      apps,
      [...jump("computer", "电脑", "Computer"), ...jump("files", "文件库", "Files")],
      [...jump("skills", "技能", "Skills"), ...jump("integrations", "集成", "Integrations")],
      [...jump("memory", "记忆", "Memory"), ...jump("voice", "语音与通话", "Voice and calls")],
      [...jump("confirmations", "审批规则", "Approvals"), ...jump("vault", "保管库", "Vault")],
      [...jump("collections", "列表", "Collections"), ...jump("groups", "新建群聊", "New group")],
      ...links,
      [
        button(t("其他助手", "Other bots"), "bots"),
        button(t("已连接的群", "Linked groups"), "groups"),
      ],
      back(chat),
    ],
  };
}

export async function botDirectory(chat: Chat, action: Action): Promise<Card> {
  const { client, actor, t, deps } = chat;
  const [connections, bots] = await Promise.all([
    deps.prisma.telegramClient.findMany({
      where: {
        userId: actor.userId,
        ownerId: client.ownerId,
        id: { not: client.id },
        bot: { userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
        routes: { some: { groupId: null, paused: false } },
      },
      select: { username: true, botId: true, telegramBotId: true },
    }),
    chat.rpc.bots.list(),
  ]);
  const addresses = new Map(
    connections
      .filter((c) => !deps.env.telegramMessagingIds?.includes(c.telegramBotId))
      .map((c) => [c.botId, c.username]),
  );
  const now = Date.now();
  const linked = bots
    .flatMap((bot) => {
      const username = addresses.get(bot.id);
      if (!username) return [];
      const status = bot.threadStatus ?? bot.status;
      const snoozed = chatSnoozed(bot, now);
      const waiting = !snoozed && isRunWaitingOnUser(status);
      const unread = !snoozed && bot.unread;
      const working = !snoozed && isRunWorking(status);
      const state = snoozed
        ? t("稍后", "Snoozed")
        : waiting
          ? status === "waiting_takeover"
            ? t("等待接管", "Take over")
            : t("待回答", "Needs input")
          : working
            ? t("进行中", "Running")
            : unread
              ? t("未读", "Unread")
              : "";
      const label = [compact(bot.name, 38), state].filter(Boolean).join(" · ");
      return [
        {
          text: unread ? `● ${label}` : label,
          url: `https://t.me/${username}`,
          bot,
          waiting,
          unread,
          working,
          snoozed,
        },
      ];
    })
    .sort(
      (a, b) =>
        Number(a.snoozed) - Number(b.snoozed) ||
        Number(b.waiting) - Number(a.waiting) ||
        Number(b.unread) - Number(a.unread) ||
        Number(b.bot.pinned) - Number(a.bot.pinned) ||
        Number(b.working) - Number(a.working) ||
        b.bot.updatedAt.localeCompare(a.bot.updatedAt),
    );
  const links = linked.map(({ text, url }) => [{ text, url }]);
  return {
    text: linked.length
      ? t("已配对的其他助手", "Other paired bots")
      : t("还没有其他已配对的助手。", "No other bots are paired yet."),
    rows: [
      ...pageOf(chat, action, links),
      [
        button(t("刷新", "Refresh"), "bots", { page: action.page }),
        ...openButton(chat, t("所有会话", "All chats"), "inbox"),
      ],
      back(chat, "app"),
    ],
  };
}

export function back(chat: Chat, command: Command = "home") {
  return [button(chat.t("‹ 返回", "‹ Back"), command)];
}

export function pageOf(chat: Chat, action: Action, buttons: Button[][], size = 7) {
  const offset = Math.max(
    0,
    Math.min(Math.floor(Math.max(buttons.length - 1, 0) / size), action.page ?? 0),
  );
  const navigation: Button[] = [];
  const { command, ...args } = action;
  if (offset)
    navigation.push(
      button(chat.t("‹ 上一页", "‹ Previous"), command, { ...args, page: offset - 1 }),
    );
  if ((offset + 1) * size < buttons.length)
    navigation.push(button(chat.t("下一页 ›", "Next ›"), command, { ...args, page: offset + 1 }));
  return [...buttons.slice(offset * size, (offset + 1) * size), navigation];
}

export async function visibleWork(chat: Chat) {
  const state = await chat.rpc.threads.get(chat.target);
  if (state.threadId !== chat.route.threadId) throw new IsolationError();
  const own = (state.activeRuns ?? (state.run ? [state.run] : [])).filter(
    (r) => r.userId === chat.actor.userId,
  );
  const failed = state.run;
  // The newest retryable failure is separate from activeRuns, including when it is empty.
  if (
    failed?.status === "failed" &&
    failed.userId === chat.actor.userId &&
    !own.some((r) => r.id === failed.id)
  )
    own.push(failed);
  const hidden = new Set<string>();
  await Promise.all(
    own
      .filter((r) => r.routineId)
      .map(async (r) => {
        if ((await runDelivery(chat, r.id)).show === "none") hidden.add(r.id);
      }),
  );
  const runs = own.filter((r) => !hidden.has(r.id));
  const actionable = answerableAskMessageIds(state, chat.actor.userId);
  const pending = state.messages.filter(
    (m) => m.runId && !hidden.has(m.runId) && actionable.has(m.id),
  );
  return { state, runs, pending };
}

export async function statusCard(
  chat: Chat,
  work?: Awaited<ReturnType<typeof visibleWork>>,
): Promise<Card> {
  const { t } = chat;
  const { state, runs, pending } = work ?? (await visibleWork(chat));
  const rows: Button[][] = [];
  const lines = runs.map((run, index) => {
    const name =
      run.routineName ||
      state.members?.find((m) => m.botId === run.botId)?.name ||
      (runs.length > 1 ? t(`任务 ${index + 1}`, `Task ${index + 1}`) : "");
    const request = pending.find((m) => m.runId === run.id);
    const status =
      run.status === "waiting_takeover"
        ? t("等待接管", "Takeover needed")
        : run.status === "waiting_input" || request
          ? t("等待回答", "Needs input")
          : run.status === "failed"
            ? t("失败", "Failed")
            : t("进行中", "Running");
    const controls: Button[] = [];
    const label = (verb: string) => [verb, name].filter(Boolean).join(" · ");
    if (request) {
      const title = label(t("处理请求", "Review"));
      if (chat.route.groupId) controls.push(...openButton(chat, title, `message:${request.id}`));
      else controls.push(button(title, "review", { id: request.id, run: run.id }, "primary"));
    }
    if (run.status === "failed" && run.retryable)
      controls.push(button(label(t("重试", "Retry")), "retry", { run: run.id }));
    else if (!["completed", "failed", "cancelled"].includes(run.status))
      controls.push(button(label(t("停止", "Stop")), "stop", { run: run.id }, "danger"));
    if (controls.length) rows.push(controls);
    const duration =
      run.status === "running" && run.startedAt
        ? formatCompactDuration(Date.now() - Date.parse(run.startedAt))
        : null;
    return [name, status, duration].filter(Boolean).join(" · ");
  });
  return {
    text: lines.join("\n") || t("当前没有运行中的任务。", "Nothing is running."),
    rows: [
      ...rows,
      [button(t("刷新", "Refresh"), "status"), ...openButton(chat, t("查看会话", "Open chat"))],
      back(chat),
    ],
  };
}

export function helpCard(chat: Chat): Card {
  const { t, client } = chat;
  return {
    text: t(
      `直接聊天，或引用原消息继续。发送地点和联系人后，确认一次即可分享。\n\n/menu  快捷菜单\n/app  收件箱、工具和应用\n/bots  打开其他助手的私聊\n/status  查看进度、停止任务\n/retry  重试失败的回复\n/model  切换模型和思考强度\n/tasks  管理定时任务\n/files  获取文件\n/search 关键词  搜索本会话\n/history  浏览历史和置顶消息\n/read  同步已读进度\n/unread  标为未读\n/pin  引用消息置顶或取消\n/react  引用消息用表情回应\n/listen  朗读引用的回复\n/settings  通知与语音\n/alerts  跨设备会话设置\n\n多助手群聊\n将已配对助手添加到只有你的私人群里，给其中一个助手管理员权限，然后在群内发送 /bind@${client.username}。`,
      `Send a message, or quote one to follow up. Confirm a shared place or contact to send it to Rakazo.\n\n/menu  Quick menu\n/app  Inbox, tools and apps\n/bots  Open another bot\n/status  Review or stop active work\n/retry  Retry a failed reply\n/model  Change model or thinking\n/tasks  Manage routines\n/files  Get files\n/search query  Search this chat\n/history  Recent and pinned messages\n/read  Mark delivered messages read\n/unread  Mark unread\n/pin  Reply to pin or unpin\n/react  Reply with a reaction\n/listen  Read the quoted reply aloud\n/settings  Notifications and voice\n/alerts  Chat settings across devices\n\nFor groups, add your paired bots to a private group with just you. Make one an admin, then send /bind@${client.username} there.`,
    ),
    rows: [back(chat)],
  };
}

export function settingsCard(chat: Chat): Card {
  const { t, client } = chat;
  const voice =
    client.voice === "always"
      ? t("每次回复", "Always")
      : client.voice === "voice"
        ? t("收到语音时", "Voice in")
        : t("手动朗读", "Manual");
  return {
    text: t("Telegram 设置", "Telegram settings"),
    rows: [
      [
        button(
          `${t("执行详情", "Activity")} · ${client.detailed ? t("完整", "Full") : t("简洁", "Compact")}`,
          "detail",
          { value: String(!client.detailed) },
        ),
      ],
      [
        button(
          `${t("消息通知", "Notifications")} · ${client.muted ? t("静音", "Silent") : t("开启", "On")}`,
          "mute",
          { value: String(!client.muted) },
        ),
      ],
      [
        button(`${t("语音回复", "Voice replies")} · ${voice}`, "voice", {
          value: client.voice === "off" ? "voice" : client.voice === "voice" ? "always" : "off",
        }),
      ],
      [
        button(t("界面语言 · 中文", "Language · English"), "language", {
          value: client.language === "zh" ? "en" : "zh",
        }),
      ],
      [
        button(t("已连接的群", "Linked groups"), "groups"),
        button(t("导出对话", "Export chat"), "export"),
      ],
      [button(t("跨设备会话设置", "Chat settings across devices"), "alerts")],
      openButton(chat, t("助手设置", "Bot settings"), "bot"),
      openButton(chat, t("所有设置", "All settings"), "settings"),
      back(chat),
    ],
  };
}

export async function models(chat: Chat, action: Action, edit?: number): Promise<number> {
  const { rpc, client, t } = chat;
  const botId = client.botId;
  const [me, bot, credentials, catalog] = await Promise.all([
    rpc.me(),
    rpc.bots.get({ botId }),
    rpc.models.credentials(),
    rpc.models.list(),
  ]);
  const key =
    bot.modelProvider && bot.modelId
      ? modelOptionKey(bot.modelProvider, bot.modelId, bot.modelCredentialId)
      : "";
  const state = botModelState({ catalog, credentials, me, modelKey: key });
  if (action.command === "chooseModel") {
    const choice = state.choices.find((c) => c.key === action.value);
    if (action.value && !choice) throw new Error("Unavailable model");
    const selected = parseModelOptionKey(choice ? state.savedModelKey(choice.key) : "");
    await rpc.bots.update({
      botId,
      modelProvider: selected?.provider ?? null,
      modelId: selected?.modelId ?? null,
      modelCredentialId: selected?.credentialId ?? null,
      thinkingLevel: null,
    });
    return models(chat, { command: "model" }, edit) as Promise<number>;
  }
  if (action.command === "chooseEffort") {
    const level = state.thinkingLevels.find((l) => l === action.value);
    if (action.value && !level) throw new Error("Unavailable effort");
    await rpc.bots.update({ botId, thinkingLevel: level ?? null });
    return models(chat, { command: "thinking" }, edit) as Promise<number>;
  }
  if (action.command === "thinking") {
    const levels = {
      off: t("关闭", "Off"),
      minimal: t("极低", "Minimal"),
      low: t("低", "Low"),
      medium: t("中", "Medium"),
      high: t("高", "High"),
      xhigh: t("极高", "Extra high"),
      max: t("最高", "Max"),
    };
    return showCard(
      chat,
      {
        text: `${bot.name} · ${t("思考强度", "Thinking")}`,
        rows: [
          [
            button(
              (!bot.thinkingLevel ? "✓ " : "") + t("跟随默认值", "Use default"),
              "chooseEffort",
              { value: "" },
            ),
          ],
          ...state.thinkingLevels.map((l) => [
            button((bot.thinkingLevel === l ? "✓ " : "") + levels[l], "chooseEffort", { value: l }),
          ]),
          back(chat, "model"),
        ],
      },
      edit,
    );
  }
  const choices = state.choices
    .filter((c) => c.key)
    .map((c) => [
      button((state.shownKey === c.key && key ? "✓ " : "") + c.label, "chooseModel", {
        value: c.key,
      }),
    ]);
  return showCard(
    chat,
    {
      text: `${bot.name} · ${t("模型", "Model")}\n${state.selectedName ?? t("工作区默认模型", "Space default")}`,
      rows: [
        [
          button((!key ? "✓ " : "") + t("跟随工作区", "Use space default"), "chooseModel", {
            value: "",
          }),
        ],
        ...pageOf(chat, action, choices),
        ...(state.thinkingLevels.length ? [[button(t("思考强度", "Thinking"), "thinking")]] : []),
        openButton(chat, t("管理模型", "Manage models"), "models"),
        back(chat),
      ],
    },
    edit,
  );
}
