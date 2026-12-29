import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import type { ProductEvent } from "@rakazo/contracts";
import {
  abortableDelay,
  isRunTerminalEvent,
  streamOpenRetryMs,
  subagentBlockFromPayload,
} from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { button, deliverCard, openButton, receipt, remember } from "./cards.js";
import type { Route } from "./connections.js";
import { deliveryFor } from "./delivery.js";
import { runFailure } from "./failure.js";
import { guardGroup, pauseGroup, senderFor } from "./groups.js";
import { LiveProgress, settleProgress } from "./progress.js";
import { messageAt, renderMessage, requestCard } from "./render.js";
import { issue } from "./runtime.js";
import type { Chat, Receiver } from "./session.js";
import { compact, openChat } from "./session.js";

async function incomingEcho(chat: Chat, messageId: string) {
  const { prisma } = chat.deps;
  const row = await prisma.message.findUnique({
    where: { id: messageId, threadId: chat.route.threadId },
    select: { clientNonce: true },
  });
  if (!row?.clientNonce) return false;
  if (row.clientNonce.startsWith("telegram-reaction-"))
    return Boolean(await receipt(chat, `reaction:${row.clientNonce}`));
  const key = `in:${row.clientNonce}`;
  const match = await receipt(chat, key);
  if (!match?.telegramId) return false;
  if (match.messageId !== messageId) await remember(chat, key, match.telegramId, messageId);
  return true;
}

async function allowed(chat: Chat) {
  if (!(await chat.stillAuthorized())) throw new IsolationError();
}

async function savedMessage(chat: Chat, event: ProductEvent) {
  const id = event.payload.messageId;
  if (typeof id !== "string") return;
  const update = event.type === "thread.message.updated";
  const previous = update
    ? await chat.deps.prisma.telegramReceipt.findMany({
        where: { routeId: chat.route.id, messageId: id },
        select: { key: true },
      })
    : [];
  if (update && !previous.length) return;
  if (event.payload.role === "user" && (await incomingEcho(chat, id))) return;
  const message = await messageAt(chat, id);
  if (!message) return;
  if (message.role === "user" && event.payload.role !== "user" && (await incomingEcho(chat, id)))
    return;
  const writer =
    message.role === "bot" ? await senderFor(chat, message.botId ?? event.botId) : chat;
  if (update) {
    for (const { key } of previous) {
      if (!key.startsWith("review:")) continue;
      const card = requestCard(writer, message);
      if (card) await deliverCard(writer, key, { ...card, silent: true }, id);
    }
    // An on-demand review or history lookup does not opt in to replaying the original.
    if (!previous.some(({ key }) => key.startsWith("message:") || key.startsWith("file:"))) return;
  }
  await renderMessage(writer, message, update);
}

/** Stopping a run leaves its question open or marks it expired. Retire the
 * keyboard on both the original prompt and any copy opened through /status. */
async function retireRequests(chat: Chat, runId: string) {
  const { api, route, deps } = chat;
  const state = await chat.rpc.threads.get(chat.target);
  if (state.threadId !== route.threadId) return;
  const keys: string[] = [];
  const questions = new Set<string>();
  for (const message of state.messages) {
    if (message.runId !== runId || message.role !== "bot") continue;
    for (const [index, b] of message.blocks.entries()) {
      if (
        (b.kind === "ask" && (b.expired || b.status !== "answered")) ||
        (b.kind === "tool_question" && (b.status === "pending" || b.status === "expired")) ||
        b.kind === "computer"
      ) {
        questions.add(message.id);
        keys.push(`message:${message.id}:card:${index}`);
      }
    }
  }
  if (!keys.length) return;
  const controls = await deps.prisma.telegramReceipt.findMany({
    where: {
      routeId: route.id,
      OR: [
        { key: { in: keys } },
        { key: { startsWith: "review:" }, messageId: { in: [...questions] } },
      ],
    },
    select: { telegramId: true },
  });
  for (const { telegramId } of controls) {
    if (!telegramId) continue;
    await guardGroup(chat);
    await bestEffort(
      "retire Telegram request",
      api.call("editMessageReplyMarkup", {
        chat_id: route.chatId,
        message_id: telegramId,
        reply_markup: { inline_keyboard: [] },
      }),
      chat.signal,
    );
  }
}

async function present(chat: Chat, event: ProductEvent, live: Map<string, LiveProgress>) {
  const { runId, type } = event;
  if (event.threadId !== chat.route.threadId) throw new IsolationError();
  if (type === "thread.cleared") {
    await Promise.all([...live.values()].map((p) => p.finish()));
    live.clear();
    await chat.deps.prisma.telegramReceipt.deleteMany({ where: { routeId: chat.route.id } });
    return;
  }
  if (
    runId &&
    (type === "run.started" || type === "thread.progress" || type === "agent.tool.called")
  ) {
    let draft = live.get(runId);
    if (!draft) {
      // Avoid replaying transient work on reconnect, or when a task finished before the preview.
      if (Date.now() - Date.parse(event.createdAt) > 30_000) return;
      await allowed(chat);
      draft = new LiveProgress(await senderFor(chat, event.botId), runId);
      live.set(runId, draft);
    }
    draft.update(event);
    return;
  }
  if (
    runId &&
    ((type === "thread.message.created" && event.payload.role !== "user") ||
      type === "run.waiting_input" ||
      isRunTerminalEvent(event))
  ) {
    await live.get(runId)?.finish();
    live.delete(runId);
  }
  if (type === "thread.message.created" || type === "thread.message.updated") {
    await allowed(chat);
    await savedMessage(chat, event);
  } else if (type === "thread.subagent" && chat.client.detailed) {
    await allowed(chat);
    const sender = await senderFor(chat, event.botId);
    const agent = subagentBlockFromPayload(event.payload);
    const state =
      agent.status === "running"
        ? chat.t("执行中", "Running")
        : agent.status === "failed"
          ? chat.t("失败", "Failed")
          : chat.t("完成", "Done");
    await deliverCard(sender, `helper:${agent.agentId}`, {
      text: compact(
        [`${agent.name} · ${state}`, agent.task, agent.progress, agent.result]
          .filter(Boolean)
          .join("\n\n"),
        3900,
      ),
      silent: true,
      rows: [openButton(sender, chat.t("查看详情", "View details"))],
    });
  } else if (runId && (isRunTerminalEvent(event) || type === "run.waiting_input")) {
    const failed = type === "run.failed";
    const stopped = type === "run.cancelled";
    const working = Boolean(await receipt(chat, `work:${runId}`));
    if (!failed && !stopped && !working) return;
    await allowed(chat);
    const sender = await senderFor(chat, event.botId);
    const { t } = sender;
    const summary = failed
      ? t("任务未完成", "Task failed")
      : stopped
        ? t("已停止", "Stopped")
        : type === "run.waiting_input"
          ? t("等待你的回复", "Waiting for your reply")
          : t("已完成", "Completed");
    if (failed || stopped)
      await bestEffort(
        "close outstanding Telegram requests",
        retireRequests(sender, runId),
        chat.signal,
      );
    if (failed) {
      const retry = event.payload.retryable === true;
      const { reason, fix } = runFailure(sender, event.payload.error);
      await deliverCard(sender, working ? `work:${runId}` : `failure:${runId}`, {
        text: [summary, reason].filter(Boolean).join("\n\n"),
        rows: [
          [
            ...(retry ? [button(t("重试", "Retry"), "retry", { run: runId })] : []),
            ...openButton(sender, t("查看详情", "View details")),
          ],
          fix,
        ],
      });
    } else if (working) await settleProgress(sender, runId, summary);
    else if (stopped) await deliverCard(sender, `cancel:${runId}`, { text: summary, silent: true });
  }
}

export async function follow(receiver: Receiver, route: Route) {
  const { signal, deps } = receiver;
  let cursor = route.cursor;
  let failures = 0;
  while (!signal.aborted) {
    const live = new Map<string, LiveProgress>();
    let retryAfter: number | undefined;
    try {
      const chat = await openChat(receiver, route);
      const destination = deliveryFor(chat);
      const stream = await chat.rpc.threads.subscribe({ ...chat.target, cursor }, { signal });
      for await (const event of stream) {
        if (signal.aborted) return;
        if (event.type === "heartbeat" || event.seq <= cursor) continue;
        try {
          const recipient = await destination(event);
          if (recipient) await present(recipient, event, live);
        } catch (error) {
          if (
            !(
              error instanceof TelegramRequestError &&
              ["rejected", "notFound", "tooLarge"].includes(error.kind)
            )
          )
            throw error;
          await deliverCard(chat, `unsupported:${event.id}`, {
            text: chat.t("此内容需要在应用内查看。", "Open the app to see this content."),
            rows: [openButton(chat, chat.t("打开会话", "Open chat"))],
          });
        }
        cursor = event.seq;
        failures = 0;
        if (
          event.type !== "thread.progress" &&
          !event.type.startsWith("agent.") &&
          event.type !== "thread.meta"
        ) {
          await deps.prisma.telegramRoute.updateMany({
            where: { id: route.id, cursor: { lt: cursor } },
            data: { cursor },
          });
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof IsolationError) {
        if (route.groupId)
          await bestEffort("suspend inaccessible Telegram group", pauseGroup(receiver, route));
        else await bestEffort("mark changed Telegram thread", issue(receiver, "moved"));
        return;
      }
      if (error instanceof TelegramRequestError) retryAfter = error.retryAfter;
      if (error instanceof TelegramRequestError && error.kind === "blocked") {
        if (route.groupId) await bestEffort("suspend Telegram group", pauseGroup(receiver, route));
        else await bestEffort("mark Telegram bot blocked", issue(receiver, "blocked"));
      }
      if (!failures)
        getLogger().warn("Telegram delivery paused, retrying from the last committed event", {
          kind:
            error instanceof TelegramRequestError
              ? error.kind
              : error instanceof Error
                ? error.name
                : "unknown",
        });
    } finally {
      await Promise.all([...live.values()].map((p) => p.finish()));
    }
    await abortableDelay(
      retryAfter ? retryAfter * 1000 : streamOpenRetryMs(undefined, failures++),
      signal,
    );
  }
}
