import { stopThreadRuns } from "@rakazo/adapters";
import { telegramParts } from "@rakazo/adapters/telegram-client";
import {
  answerableAskMessageIds,
  askSelection,
  isApprovalAskBlock,
  isSecretAskBlock,
  ringingCall,
  toggleAskChoice,
} from "@rakazo/core";
import { IsolationError, runAsTenant } from "@rakazo/db";
import { resolveThreadTarget } from "../threads/thread-target.js";
import type { Action } from "./cards.js";
import { button, openButton, remember, showCard } from "./cards.js";
import { chatSettings } from "./chat-settings.js";
import { settingsChanged } from "./connections.js";
import { downloadFile, files, fileVersions } from "./files.js";
import { requestGroup } from "./group-picker.js";
import { bindGroup, createGroup, groupMenu, guardGroup, linkedGroupCard } from "./groups.js";
import { history, historyItem, search, textPages } from "./history.js";
import { speak } from "./media.js";
import {
  back,
  botDirectory,
  helpCard,
  home,
  models,
  pageOf,
  settingsCard,
  shortcuts,
  statusCard,
  visibleWork,
} from "./menus.js";
import { draftId, formatSteps } from "./progress.js";
import { saveOptions, selectedOptions } from "./question-selection.js";
import { asReaction, pickReaction, reactTo } from "./reactions.js";
import { approvalVersion, askCard, messageAt, requestCard, visibleText } from "./render.js";
import { routines, routineVersion } from "./routines.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

export async function stopRun(chat: Chat, id?: string, draft?: number) {
  const { actor, target, deps, route, t } = chat;
  const work = await visibleWork(chat);
  const running = work.runs.filter((r) => !["failed", "cancelled", "completed"].includes(r.status));
  const selected = id
    ? running.find((r) => r.id === id)
    : draft
      ? running.find((r) => draftId(r.id) === draft)
      : running.length === 1
        ? running[0]
        : null;
  if (!id && !draft && running.length > 1) return showCard(chat, await statusCard(chat, work));
  if (!selected)
    return showCard(chat, {
      text: t("这项任务已经结束。", "This task already ended."),
      silent: true,
    });
  await runAsTenant(actor, async () => {
    const current = await resolveThreadTarget(deps.prisma, actor, target);
    if (current.threadId !== route.threadId) throw new IsolationError();
    await stopThreadRuns(deps, actor, current, { runId: selected.id, userId: actor.userId });
  });
}

async function answer(chat: Chat, action: Action, edit?: number) {
  const { rpc, route, actor, target, t } = chat;
  const snapshot = await rpc.threads.get(target);
  const current = snapshot.messages.find((m) => m.id === action.id);
  if (
    snapshot.threadId !== route.threadId ||
    !current ||
    !answerableAskMessageIds(snapshot, actor.userId).has(current.id)
  ) {
    return showCard(chat, {
      text: t("请求已处理或过期。", "Already handled or expired."),
      silent: true,
    });
  }
  const msg = current.blocks.find((b) => b.kind === "ask" && b.status !== "answered");
  const question = current.blocks.find((b) => b.kind === "tool_question" && b.status === "pending");
  if (question?.kind === "tool_question") {
    if (question.question.fields.length || route.groupId) throw new IsolationError();
    await rpc.threads.answerToolQuestion({
      ...target,
      messageId: current.id,
      action: action.command === "decline" ? "decline" : "accept",
    });
    return;
  }
  if (msg?.kind !== "ask" || !current.runId || action.run !== current.runId)
    throw new IsolationError();
  const args = {
    ...target,
    messageId: current.id,
    runId: current.runId,
    expectedThreadId: route.threadId,
  };
  if (msg.approvalEffectId || action.version) {
    if (!msg.approvalEffectId || !action.version || action.version !== approvalVersion(msg))
      return showCard(chat, {
        text: t(
          "这项请求已变更，请核对最新内容。",
          "This request changed. Review the latest version.",
        ),
        rows: [openButton(chat, t("打开请求", "Open request"), `message:${current.id}`)],
        silent: true,
      });
    if (
      route.groupId ||
      !isApprovalAskBlock(msg) ||
      (action.value !== "allow" && action.value !== "deny")
    )
      throw new IsolationError();
    await rpc.threads.answer({
      ...args,
      approvalEffectId: msg.approvalEffectId,
      answer: action.value,
    });
  } else if (isSecretAskBlock(msg)) {
    if (action.command !== "decline") throw new IsolationError();
    await rpc.threads.answer({ ...args, dismiss: true, answer: "" });
  } else if (action.command === "question") {
    await guardGroup(chat);
    const prompt = await chat.api.call("sendMessage", {
      chat_id: route.chatId,
      text: compact(msg.text, 4096),
      reply_markup: {
        force_reply: true,
        input_field_placeholder: t("输入回答", "Your answer"),
      },
    });
    await remember(chat, `prompt:${prompt.message_id}`, prompt.message_id, current.id);
  } else if (action.command === "toggle" && msg.multiple) {
    const option = action.value;
    if (!option || !msg.actions?.some((a) => a.id === option)) throw new IsolationError();
    const currentIds = await selectedOptions(chat, current.id);
    const add = !action.selected?.includes(option);
    const selection =
      add === currentIds.includes(option) ? currentIds : toggleAskChoice(currentIds, option);
    if (selection.length > 4)
      return showCard(chat, {
        text: t("最多选 4 项。", "Choose up to four options."),
        silent: true,
      });
    await saveOptions(chat, current.id, selection);
    await showCard(chat, askCard(chat, current, msg, selection), edit);
  } else {
    const selection = msg.multiple ? await selectedOptions(chat, current.id) : [];
    if (
      action.command === "submit" &&
      (selection.length !== action.selected?.length ||
        selection.some((id) => !action.selected?.includes(id)))
    )
      return showCard(chat, askCard(chat, current, msg, selection), edit);
    const value = msg.multiple
      ? askSelection(selection, action.command === "submit" ? undefined : action.value)
      : action.value;
    if (!value) throw new IsolationError();
    await rpc.threads.answer({ ...args, answer: value });
  }
}

/** A pasted answer to a protected form must never reach the model as an ordinary follow-up. */
export async function protectInput(chat: Chat, reply?: string) {
  const { route, actor, rpc, target, t } = chat;
  const waiting = await chat.deps.prisma.run.findFirst({
    where: {
      threadId: route.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      status: "waiting_input",
    },
    select: { id: true },
  });
  if (!waiting && !reply) return false;
  const snapshot = waiting ? await rpc.threads.get(target) : null;
  const pending = answerableAskMessageIds(snapshot, actor.userId);
  const protectedRequest = snapshot?.messages.find(
    (m) => pending.has(m.id) && m.blocks.some(isSecretAskBlock),
  );
  if (protectedRequest) {
    await showCard(chat, {
      text: t(
        "正在等待安全输入。这条消息没有转发给助手。请打开原请求填写，或取消请求后继续聊天。",
        "Secure input is pending. This message was not forwarded. Use the secure form or dismiss the request to continue.",
      ),
      rows: [
        openButton(chat, t("打开请求", "Open request"), `message:${protectedRequest.id}`),
        ...(!route.groupId
          ? [
              [
                button(t("取消请求", "Dismiss"), "decline", {
                  id: protectedRequest.id,
                  run: protectedRequest.runId,
                }),
              ],
            ]
          : []),
      ],
      protect: true,
    });
    return true;
  }
  if (!reply) return false;
  const parent = snapshot?.messages.find((m) => m.id === reply) ?? (await messageAt(chat, reply));
  if (
    !parent?.blocks.some(
      (b) =>
        isSecretAskBlock(b) ||
        (b.kind === "ask" && (b.approvalEffectId || b.instructionUpdate)) ||
        b.kind === "tool_question",
    )
  )
    return false;
  await showCard(chat, {
    text: chat.t("请用原卡片上的按钮处理此请求。", "Use the controls on the original request."),
    rows: [openButton(chat, chat.t("打开请求", "Open request"), `message:${reply}`)],
  });
  return true;
}

/** Ordinary quoted questions use the same answer endpoint as the web client. */
export async function replyToQuestion(chat: Chat, id: string, text: string) {
  const message = await messageAt(chat, id);
  const ask = message?.blocks.find((b) => b.kind === "ask");
  if (!message || !ask) return false;
  if (isSecretAskBlock(ask) || ask.approvalEffectId || ask.instructionUpdate)
    throw new IsolationError();
  if (ask.status === "answered") return false;
  await answer(chat, { command: "answer", id, run: message.runId, value: text });
  return true;
}

export async function perform(chat: Chat, action: Action, nonce: string, edit?: number) {
  const { t, rpc, target, client, route, deps } = chat;
  const show = (card: Parameters<typeof showCard>[1]) => showCard(chat, card, edit);
  const { command, id, value } = action;
  if (command === "focus" || command === "dismissFocus") {
    if (!id || route.groupId) throw new IsolationError();
    const message = await messageAt(chat, id);
    const choice = message?.blocks.find((b) => b.kind === "choice");
    if (!choice || choice.answerId || (message?.botId && message.botId !== client.botId)) {
      return showCard(chat, {
        text: t("请求已处理或过期。", "Already handled or expired."),
        silent: true,
      });
    }
    if (command === "dismissFocus") return rpc.onboarding.dismissFocus({ botId: client.botId });
    if (!value || !choice.options.some((option) => option.id === value)) throw new IsolationError();
    return rpc.onboarding.choose({ botId: client.botId, optionId: value });
  }
  if (["answer", "toggle", "question", "submit", "decline"].includes(command))
    return answer(chat, action, edit);
  if (command === "stop") return stopRun(chat, action.run);
  if (command === "retry") {
    const { runs } = await visibleWork(chat);
    const failed = runs.find(
      (r) => r.status === "failed" && r.retryable && (!action.run || r.id === action.run),
    );
    if (!failed)
      return showCard(chat, { text: t("没有可重试的任务。", "No failed task to retry.") });
    await rpc.threads.retry({ ...target, runId: failed.id });
    return;
  }
  if (command === "status") return show(await statusCard(chat));
  if (command === "review") {
    if (route.groupId || !id || !action.run) throw new IsolationError();
    const { pending } = await visibleWork(chat);
    const message = pending.find((m) => m.id === id && m.runId === action.run);
    const selected = message?.blocks.some((b) => b.kind === "ask" && b.multiple)
      ? await selectedOptions(chat, message.id)
      : undefined;
    const card = message && requestCard(chat, message, selected);
    if (!card)
      return show({ text: t("请求已处理或过期。", "Already handled or expired."), silent: true });
    const sent = await showCard(chat, { ...card, silent: true });
    await remember(chat, `review:${sent}`, sent, id);
    return;
  }
  if (command === "progress" && id) {
    const message = await messageAt(chat, id);
    if (!message) throw new IsolationError();
    const steps = message.blocks.flatMap((b) => (b.kind === "steps" ? b.steps : []));
    const parts = telegramParts(formatSteps(steps, Infinity) || t("已完成", "Completed"));
    const page = Math.min(action.page ?? 0, parts.length - 1);
    const part = parts[page]!;
    return showCard(
      chat,
      {
        text: part.text,
        plain: part.plain,
        markdown: Boolean(part.parse_mode),
        rows: [
          textPages(chat, "progress", id, page, parts.length),
          openButton(chat, t("在应用中查看", "View in the app"), `message:${id}`),
        ],
        replyTo: edit,
        silent: true,
      },
      action.page === undefined ? undefined : edit,
    );
  }
  if (command === "listen" && id) {
    const message = await messageAt(chat, id);
    const text = message && visibleText(message);
    if (!text || message.role !== "bot") throw new IsolationError();
    try {
      const voice = await speak(chat, id, text, edit, action.page, value);
      await remember(chat, `speech:${voice.message_id}`, voice.message_id, id);
      return;
    } catch {
      return showCard(chat, {
        text: t(
          "无法朗读这条消息。请检查语音设置或重新打开原文。",
          "Can’t read this message aloud. Check voice settings or reopen the original.",
        ),
        rows: [openButton(chat, t("语音设置", "Voice settings"), "voice")],
      });
    }
  }
  if (
    command === "alerts" ||
    command === "muteChat" ||
    command === "pinChat" ||
    command === "snooze"
  )
    return show(await chatSettings(chat, action));
  if (command === "read" || command === "unread") {
    if (command === "unread") {
      await rpc.threads.markUnread({ ...target, messageId: id });
      return showCard(chat, { text: t("已标为未读", "Marked unread"), silent: true });
    }
    // A browser may already have posted messages Telegram has yet to receive.
    const displayed = id
      ? (await messageAt(chat, id))?.seq
      : (
          await deps.prisma.message.findFirst({
            where: {
              threadId: route.threadId,
              id: {
                in: (
                  await deps.prisma.telegramReceipt.findMany({
                    where: {
                      routeId: route.id,
                      messageId: { not: null },
                      telegramId: { not: null },
                    },
                    orderBy: { createdAt: "desc" },
                    take: 40,
                    select: { messageId: true },
                  })
                ).flatMap((r) => (r.messageId ? [r.messageId] : [])),
              },
            },
            orderBy: { seq: "desc" },
            select: { seq: true },
          })
        )?.seq;
    if (displayed == null)
      return showCard(chat, {
        text: t("还没有可标记的消息。", "No messages to mark yet."),
        silent: true,
      });
    await rpc.threads.markRead({ ...target, displayedSeq: displayed });
    return showCard(chat, { text: t("已标为已读", "Marked read"), silent: true });
  }
  if (command === "react" && id && edit) return pickReaction(chat, id, edit);
  if (command === "emoji" && id && edit) {
    const emoji = asReaction(value);
    if (!emoji) throw new IsolationError();
    await reactTo(chat, id, emoji, nonce, edit);
    return show({ text: t(`已回应 ${emoji}`, `Reacted ${emoji}`), silent: true });
  }
  if (command === "pin" && id) {
    const pinned =
      value === undefined
        ? !(await rpc.threads.pins(target)).some((p) => p.messageId === id)
        : value === "true";
    await rpc.threads.setPin({ ...target, messageId: id, pinned });
    if (value !== undefined)
      return historyItem(chat, { command: "chat", id, page: action.page }, edit);
    return showCard(chat, {
      text: pinned ? t("已置顶", "Pinned") : t("已取消置顶", "Unpinned"),
      silent: true,
    });
  }
  if (command === "history" || command === "pins") return history(chat, action, edit);
  if (command === "chat" || command === "attachment") return historyItem(chat, action, edit);
  if (command === "files" || command === "botFiles") return files(chat, action, edit);
  if (command === "versions") return fileVersions(chat, action, edit);
  if (command === "file" && id) return downloadFile(chat, id, action.size);
  if (command === "search") return search(chat, value, edit);
  if (route.groupId) {
    if (command === "home" || command === "help" || command === "app") return show(groupMenu(chat));
    return show({
      text: t("请在私聊中管理助手。", "Manage this bot in private."),
      rows: [
        [{ text: t("打开私聊", "Open private chat"), url: `https://t.me/${client.username}` }],
      ],
    });
  }
  const botId = client.botId;
  switch (command) {
    case "declineCall": {
      const message = id && (await messageAt(chat, id));
      const call = message && message.botId === botId && ringingCall([message]);
      if (!call || call.callId !== value)
        return showCard(chat, { text: t("来电已结束。", "This call has ended."), silent: true });
      await rpc.notifications.declineIncomingCall({ callId: call.callId });
      return;
    }
    case "app":
      return show(await shortcuts(chat));
    case "bots":
      return show(await botDirectory(chat, action));
    case "home":
      return show(home(chat, (await rpc.bots.get({ botId })).name));
    case "help":
      return show(helpCard(chat));
    case "settings":
      return show(settingsCard(chat));
    case "export": {
      const result = await rpc.threads.exportMarkdown(target);
      return chat.api.upload(route.chatId, {
        name: result.fileName,
        mimeType: "text/markdown",
        bytes: Buffer.from(result.markdown),
      });
    }
    case "model":
    case "thinking":
    case "chooseModel":
    case "chooseEffort":
      return models(chat, action, edit);
    case "tasks":
    case "routine":
    case "taskHistory":
      return routines(chat, action, edit);
    case "stopRoutine":
    case "toggleRoutine":
    case "run": {
      const task = (await rpc.routines.list({ botId, includeActiveRuns: true })).find(
        (r) => r.id === id && r.editable !== false,
      );
      if (!task) throw new IsolationError();
      if (command === "stopRoutine") {
        if (action.run && action.run === task.activeRunId)
          await rpc.routines.stopRun({ botId, routineId: task.id, runId: action.run });
        return routines(chat, { command: "routine", id: task.id }, edit);
      }
      if (action.version !== routineVersion(task))
        return routines(chat, { command: "routine", id: task.id }, edit);
      if (command === "run") {
        if (task.activeRunId) return routines(chat, { command: "routine", id: task.id }, edit);
        await rpc.routines.testRun({ routineId: task.id, clientNonce: nonce });
        return routines(chat, { command: "routine", id: task.id }, edit);
      }
      await rpc.routines.update({ routineId: task.id, active: value === "true" });
      return routines(chat, { command: "routine", id: task.id }, edit);
    }
    case "language":
    case "mute":
    case "voice":
    case "detail":
    case "splitReplies": {
      const updated = await deps.prisma.telegramClient.update({
        where: { id: client.id },
        data: {
          ...(command === "detail" ? { detailed: value === "true" } : {}),
          ...(command === "splitReplies" ? { splitReplies: value === "true" } : {}),
          ...(command === "mute" ? { muted: value === "true" } : {}),
          ...(command === "voice" ? { voice: value } : {}),
          ...(command === "language" ? { language: value } : {}),
        },
      });
      Object.assign(client, {
        language: updated.language,
        muted: updated.muted,
        detailed: updated.detailed,
        splitReplies: updated.splitReplies,
        voice: updated.voice,
      });
      await show(settingsCard(chat));
      return settingsChanged(deps, client.userId, true);
    }
    case "pickGroup":
      return requestGroup(chat);
    case "groups": {
      const status = await rpc.telegramClient.get({ botId });
      return show({
        text: status?.groups.length
          ? t("已连接的群聊", "Linked groups")
          : t(
              "私人群需要你和 2–10 个已配对的助手。",
              "A private group needs you and 2–10 paired bots.",
            ),
        rows: [
          ...pageOf(
            chat,
            action,
            status?.groups.map((g) => [
              button(
                g.paused ? t(`已暂停 · ${g.name}`, `Paused · ${g.name}`) : g.name,
                "linkedGroup",
                { id: g.id },
              ),
            ]) ?? [],
          ),
          [button(t("选择已有群", "Choose existing group"), "pickGroup")],
          [
            {
              text: t("添加到私人群", "Add to a private group"),
              url: `https://t.me/${client.username}?startgroup=rakazo`,
            },
          ],
          [button(t("‹ 返回", "‹ Back"), "settings")],
        ],
      });
    }
    case "createGroup":
      if (id && value) return createGroup(chat, id, value, edit);
      break;
    case "confirmBind":
      if (id && value && action.version) return bindGroup(chat, id, value, action.version, edit);
      return show({ text: t("请在群里重新发送 /bind。", "Send /bind in the group again.") });
    case "linkedGroup":
    case "unbind":
      if (id) return show(await linkedGroupCard(chat, id, command === "unbind"));
      break;
    case "confirmUnbind":
      if (id && action.version) {
        await rpc.telegramClient.update({
          botId,
          clientId: client.id,
          action: { kind: "unlinkGroup", groupId: id, routeId: action.version },
        });
        return show({
          text: t("已解除群同步", "Group disconnected"),
          rows: [[button(t("已连接的群聊", "Linked groups"), "groups")]],
        });
      }
      return show({
        text: t("请重新打开群聊设置。", "Reopen group settings."),
        rows: [[button(t("已连接的群聊", "Linked groups"), "groups")]],
      });
    case "computer": {
      const open = openButton(chat, t("打开电脑", "Open computer"), "computer");
      return show({
        text: open.length
          ? t("助手电脑", "Computer")
          : t(
              "请在 Web 或桌面端打开助手电脑。Mini App 需要 HTTPS 地址。",
              "Open the computer on web or desktop. The Mini App needs an HTTPS address.",
            ),
        rows: [open, back(chat)],
      });
    }
    default:
      break;
  }
}
