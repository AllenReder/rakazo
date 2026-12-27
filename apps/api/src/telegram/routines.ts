import type { Routine, RoutineRun } from "@rakazo/contracts";
import { ROUTINE_HISTORY_FIRST_PAGE_SIZE } from "@rakazo/contracts";
import type { Action, Button, Card } from "./cards.js";
import { button, openButton, showCard } from "./cards.js";
import { digest } from "./connections.js";
import { back, pageOf } from "./menus.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

export function routineVersion(task: Routine) {
  return digest(
    JSON.stringify([
      task.name,
      task.prompt,
      task.active,
      task.crons,
      task.timezone,
      task.resultDelivery,
      task.inChat,
      task.modelId,
      task.modelProvider,
      task.thinkingLevel,
      task.useComputer,
    ]),
  );
}

function status({ t }: Chat, run: RoutineRun) {
  if (run.deliveryFailed) return t("未全部送达", "Delivery incomplete");
  if (run.status === "failed") return t("失败", "Failed");
  if (run.status === "cancelled") return t("已停止", "Stopped");
  if (run.status === "waiting_input") return t("等待回复", "Needs input");
  if (run.status === "waiting_takeover") return t("等待接管", "Needs takeover");
  if (run.status !== "completed") return t("运行中", "Running");
  if (run.groupsPosted)
    return t(`已送达 ${run.groupsPosted} 个群`, `Sent to ${run.groupsPosted} groups`);
  return t("已完成", "Completed");
}

function localTime(chat: Chat, routine: Routine, at: string) {
  return new Intl.DateTimeFormat(chat.client.language === "zh" ? "zh-CN" : "en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: routine.timezone,
  }).format(new Date(at));
}

async function history(chat: Chat, selected: Routine, action: Action): Promise<Card> {
  const { t, rpc } = chat;
  const { runs, nextCursor } = await rpc.routines.history({
    routineId: selected.id,
    limit: ROUTINE_HISTORY_FIRST_PAGE_SIZE,
    before: action.run && action.value ? { id: action.run, createdAt: action.value } : undefined,
  });
  const lines = runs.map(
    (run) => `${localTime(chat, selected, run.createdAt)} · ${status(chat, run)}`,
  );
  const rows: Button[][] = [];
  for (const run of runs) {
    if (!run.messageId) continue;
    const link = `message:${run.messageId}`;
    const time = localTime(chat, selected, run.createdAt);
    rows.push(
      openButton(
        chat,
        t(`查看 ${time} 的结果`, `Open result · ${time}`),
        run.groupId ? `group:${run.groupId}:${link}` : link,
      ),
    );
  }
  if (nextCursor)
    rows.push([
      button(t("更早的记录", "Earlier runs"), "taskHistory", {
        id: selected.id,
        run: nextCursor.id,
        value: nextCursor.createdAt,
      }),
    ]);
  rows.push([
    button(t("‹ 返回", "‹ Back"), "routine", { id: selected.id }),
    button(t("刷新", "Refresh"), "taskHistory", { id: selected.id }),
  ]);
  return {
    text: `${selected.name} · ${selected.timezone}\n\n${lines.join("\n") || t("还没有执行记录。", "No runs yet.")}`,
    rows,
  };
}

async function detail(chat: Chat, selected: Routine): Promise<Card> {
  const { t, rpc } = chat;
  const id = selected.id;
  const version = routineVersion(selected);
  const next = selected.nextRunAt ? localTime(chat, selected, selected.nextRunAt) : null;
  const delivery = selected.resultDelivery;
  const destinations = delivery?.groupIds.length
    ? await rpc.routines.deliveryGroups({ botId: chat.client.botId })
    : [];
  const audience = delivery
    ? [
        ...(delivery.originalChat ? [t("原会话", "Original chat")] : []),
        ...delivery.groupIds.map(
          (id) =>
            destinations.find((g) => g.id === id)?.name ?? t("群聊不可用", "Group unavailable"),
        ),
      ]
    : [];
  const rows: Button[][] = [];
  if (selected.editable !== false)
    rows.push([
      selected.activeRunId
        ? button(
            t("停止本次执行", "Stop run"),
            "stopRoutine",
            { id, run: selected.activeRunId },
            "danger",
          )
        : button(
            t("立即运行", "Run now"),
            "run",
            { id, version, value: selected.lastRunAt ?? "" },
            "primary",
          ),
      button(selected.active ? t("暂停", "Pause") : t("启用", "Enable"), "toggleRoutine", {
        id,
        version,
        value: String(!selected.active),
      }),
    ]);
  rows.push([
    button(t("执行记录", "History"), "taskHistory", { id }),
    ...openButton(chat, t("编辑任务", "Edit routine"), `routine:${id}`),
  ]);
  rows.push([
    button(t("‹ 返回", "‹ Back"), "tasks"),
    button(t("刷新", "Refresh"), "routine", { id }),
  ]);
  return {
    text: [
      selected.name,
      compact(selected.prompt, 1800),
      selected.activeRunId ? t("正在运行", "Running") : null,
      !selected.active
        ? t("已暂停", "Paused")
        : next
          ? `${t("下次运行", "Next run")} · ${next} (${selected.timezone})`
          : t("已启用", "Enabled"),
      selected.scheduleDelayed ? t("调度有延迟", "Schedule delayed") : null,
      audience.length ? `${t("发送到", "Deliver to")} · ${audience.join("、")}` : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
    rows,
    protect: true,
  };
}

export async function routines(chat: Chat, action: Action, edit?: number) {
  const { t, client, rpc } = chat;
  const list = await rpc.routines.list({ botId: client.botId, includeActiveRuns: true });
  const selected = list.find((r) => r.id === action.id);
  if (selected)
    return showCard(
      chat,
      action.command === "taskHistory"
        ? await history(chat, selected, action)
        : await detail(chat, selected),
      edit,
    );
  const buttons = list
    .sort(
      (a, b) =>
        Number(Boolean(b.activeRunId)) - Number(Boolean(a.activeRunId)) ||
        Number(b.active) - Number(a.active) ||
        (a.nextRunAt ?? "z").localeCompare(b.nextRunAt ?? "z"),
    )
    .map((r) => [
      button(`${r.activeRunId ? "▶  " : r.active ? "" : "Ⅱ  "}${r.name}`, "routine", { id: r.id }),
    ]);
  return showCard(
    chat,
    {
      text: buttons.length ? t("定时任务", "Routines") : t("还没有定时任务。", "No routines yet."),
      rows: [
        ...pageOf(chat, action, buttons),
        openButton(chat, t("管理定时任务", "Manage routines"), "routines"),
        back(chat),
      ],
    },
    edit,
  );
}
