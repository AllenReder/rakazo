import {
  canSendPlainInstead,
  replyBubbles,
  richMarkdown,
  TelegramRequestError,
  telegramParts,
} from "@rakazo/adapters/telegram-client";
import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID, NO_RESPONSE } from "@rakazo/contracts";
import {
  callIsRinging,
  isApprovalAskBlock,
  isQuestionAskBlock,
  isSecretAskBlock,
  resolveAskChoice,
  speakable,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { Button, Card } from "./cards.js";
import { button, deliverCard, openButton, receipt, remember } from "./cards.js";
import { digest } from "./connections.js";
import { fileUnavailable, sendFile, speak } from "./media.js";
import { formatSteps } from "./progress.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

type Ask = Extract<MessageBlock, { kind: "ask" }>;
/** Bind a one-time decision to both the effect and the review text the owner saw. */
export function approvalVersion(ask: Ask) {
  return digest(
    JSON.stringify([
      ask.approvalEffectId,
      ask.text,
      ask.detail,
      ask.actions,
      ask.receipt,
      ask.emailEnvelope,
      ask.outgoingDraft,
      ask.instructionUpdate,
      ask.routineUpdate,
    ]),
  );
}

export function askCard(
  chat: Chat,
  message: ThreadMessage,
  ask: Ask,
  selected: string[] = [],
): Card {
  const { t, route } = chat;
  const id = message.id;
  const run = message.runId;
  const secret = isSecretAskBlock(ask);
  const approval = Boolean(ask.approvalEffectId);
  const full = () => openButton(chat, t("打开请求", "Open request"), `message:${id}`);
  const heading = secret
    ? t("需要安全输入", "Secure input needed")
    : route.groupId && approval
      ? t("私下确认", "Private approval")
      : ask.text;
  const options = ask.actions?.filter((a) => a.id !== AGENT_IMPORT_ASK_ACTION_ID) ?? [];
  if (ask.status === "answered" || ask.expired || ask.dismissed) {
    const choice = resolveAskChoice(ask.answer ?? "", options);
    // Echo only labels the card already offered. Never duplicate typed answers or secure input.
    const picked = isQuestionAskBlock(ask)
      ? ask.selectedIds
        ? options
            .filter((a) => ask.selectedIds?.includes(a.id))
            .map((a) => a.label)
            .join(t("、", ", "))
        : choice?.label
      : undefined;
    const status = ask.expired
      ? t("已过期", "Expired")
      : ask.dismissed
        ? t("已取消", "Dismissed")
        : approval && choice?.id === "deny"
          ? t("已拒绝", "Declined")
          : approval && choice?.id === "allow"
            ? t("已允许", "Approved")
            : picked || t("已处理", "Answered");
    return { text: `${compact(heading, 3500)}\n\n✓ ${compact(status, 500)}`, silent: true };
  }
  if (secret || (route.groupId && approval) || ask.instructionUpdate) {
    return {
      text: secret
        ? t(
            "需要凭据或验证码。请在安全表单内填写，别发到聊天里。",
            "Enter credentials or codes in the secure form. Keep them out of chat.",
          )
        : t("有一项操作需要你私下确认。", "Review this action in private."),
      rows: [
        full(),
        ...(!route.groupId && secret
          ? [[button(t("取消请求", "Dismiss"), "decline", { id, run })]]
          : []),
      ],
      protect: true,
    };
  }
  const title = approval ? t("需要确认", "Approval needed") : t("需要你回答", "Your input");
  const body = [title, heading, ask.detail].filter(Boolean).join("\n\n");
  if (approval) {
    const version = approvalVersion(ask);
    const buttons =
      isApprovalAskBlock(ask) &&
      body.length <= 4000 &&
      !ask.receipt &&
      !ask.emailEnvelope &&
      !ask.outgoingDraft &&
      !ask.instructionUpdate &&
      !ask.routineUpdate;
    return {
      text: compact(body, 4000),
      protect: true,
      rows: [
        ...(buttons
          ? [
              [
                button(
                  t("允许一次", "Allow once"),
                  "answer",
                  { id, run, version, value: "allow" },
                  "success",
                ),
                button(
                  t("拒绝", "Decline"),
                  "answer",
                  { id, run, version, value: "deny" },
                  "danger",
                ),
              ],
            ]
          : []),
        full(),
      ],
    };
  }
  const rows = options
    .slice(0, 12)
    .map((a) => [
      button(
        (ask.multiple ? (selected.includes(a.id) ? "✓ " : "○ ") : "") + a.label,
        ask.multiple ? "toggle" : "answer",
        { id, run, value: a.id, ...(ask.multiple ? { selected } : {}) },
      ),
    ]);
  if (ask.multiple && selected.length)
    rows.push([
      button(t("提交选择", "Submit selection"), "submit", { id, run, selected }, "primary"),
    ]);
  rows.push([
    button(
      options.length
        ? ask.multiple && selected.length
          ? t("补充文字", "Add text")
          : t("其他回答", "Other answer")
        : t("回复", "Reply"),
      "question",
      { id, run },
    ),
  ]);
  if ((ask.actions?.length ?? 0) !== options.length || options.length > 12 || body.length > 4000)
    rows.push(full());
  return { text: compact(body, 4000), rows };
}

export function visibleText(message: Pick<ThreadMessage, "blocks">) {
  if (message.blocks.some((b) => b.kind === "delivery")) return "";
  return message.blocks
    .flatMap((b) => {
      switch (b.kind) {
        case "text":
        case "handoff":
          return b.text.trim() === NO_RESPONSE ? [] : [b.text];
        case "card":
          return b.lines.map((line) => `${line.k} · ${line.v}`);
        default:
          return [];
      }
    })
    .join("\n\n")
    .trim();
}

export function messageSummary(message: ThreadMessage) {
  if (message.blocks.some((b) => b.kind === "delivery")) return "";
  return (
    visibleText(message) ||
    message.blocks
      .flatMap((b) => {
        switch (b.kind) {
          case "ask":
            return isSecretAskBlock(b) || b.approvalEffectId ? [] : [b.text];
          case "image":
          case "file":
          case "chart":
            return [b.name];
          case "page":
          case "cloud_agent":
            return [b.title];
          case "subagent":
            return [b.name];
          default:
            return [];
        }
      })
      .join(" · ")
  );
}

export function requestCard(chat: Chat, message: ThreadMessage, selected?: string[]): Card | null {
  if (message.blocks.some((b) => b.kind === "delivery")) return null;
  const block =
    message.blocks.find((b) => b.kind === "ask" || b.kind === "tool_question") ??
    message.blocks.find((b) => b.kind === "computer");
  if (block?.kind === "ask" && selected) return askCard(chat, message, block, selected);
  return block ? blockCard(chat, message, block) : null;
}

function blockCard(chat: Chat, message: ThreadMessage, block: MessageBlock): Card | null {
  const { t } = chat;
  const rows = (title: string, destination = `message:${message.id}`) => [
    openButton(chat, title, destination),
  ];
  const details = () => rows(t("查看详情", "View details"));
  switch (block.kind) {
    case "ask":
      return askCard(chat, message, block);
    case "choice":
      return {
        text: [
          block.question,
          block.subtitle,
          block.options.find((o) => o.id === block.answerId)?.label,
        ]
          .filter(Boolean)
          .join("\n"),
        rows:
          block.answerId || chat.route.groupId
            ? []
            : [
                ...block.options.map((o) => [
                  button(o.label, "focus", { id: message.id, value: o.id }),
                ]),
                [button(t("跳过", "Skip"), "dismissFocus", { id: message.id })],
              ],
      };
    case "tool_question":
      return {
        text: chat.route.groupId
          ? t("有一项请求需要私下处理。", "A request needs your private review.")
          : `${block.question.source} · ${block.question.message}`,
        rows:
          block.status !== "pending"
            ? []
            : chat.route.groupId || block.question.fields.length
              ? details()
              : [
                  [
                    button(t("确认", "Accept"), "answer", { id: message.id, value: "accept" }),
                    button(t("拒绝", "Decline"), "decline", { id: message.id }),
                  ],
                ],
      };
    case "subagent": {
      const state =
        block.status === "running"
          ? t("执行中", "Running")
          : block.status === "completed"
            ? t("已完成", "Done")
            : t("失败", "Failed");
      return {
        text: [`${block.name} · ${state}`, block.task, block.progress, block.result]
          .filter(Boolean)
          .join("\n\n"),
        silent: true,
        rows: details(),
      };
    }
    case "cloud_agent":
      return { text: `${block.title}\n${block.branch ?? ""}`, rows: details(), silent: true };
    case "page":
      return { text: block.title, rows: rows(t("打开页面", "Open page"), `page:${block.pageId}`) };
    case "computer":
      return {
        text: block.text || t("需要接管电脑", "Take control of the computer"),
        rows: rows(t("打开电脑", "Open computer"), "computer"),
      };
    case "call_request": {
      if (chat.route.groupId) return null;
      const state = block.status === "ringing" && !callIsRinging(block) ? "missed" : block.status;
      const title = {
        ringing: t("来电", "Incoming call"),
        answered: t("已接听", "Answered"),
        declined: t("已拒接", "Declined"),
        missed: t("未接来电", "Missed call"),
      }[state];
      return {
        text: [title, block.reason].filter(Boolean).join("\n\n"),
        rows:
          state === "ringing" && chat.deps.env.phoneCallsEnabled
            ? [
                [
                  ...openButton(chat, t("打开接听", "Open to answer"), "call"),
                  button(
                    t("拒接", "Decline"),
                    "declineCall",
                    { id: message.id, value: block.callId },
                    "danger",
                  ),
                ],
              ]
            : [],
        silent: state !== "ringing",
      };
    }
    case "voice_call":
      return { text: block.title, rows: details() };
    case "phone_call":
      return {
        text: [block.toLabel, block.goal, block.outcome, block.question].filter(Boolean).join("\n"),
        rows: details(),
      };
    case "app_connect":
    case "connect":
    case "mcp_approval":
      return { text: block.name, rows: details() };
    case "app":
      return { text: t("交互卡片", "Interactive card"), rows: details() };
    case "chart":
      return { text: block.name, rows: rows(t("查看图表", "Open chart")) };
    case "routine_event":
      return {
        text: `${
          {
            created: t("已创建定时任务", "Routine created"),
            updated: t("已更新定时任务", "Routine updated"),
            enabled: t("已启用定时任务", "Routine enabled"),
            disabled: t("已暂停定时任务", "Routine paused"),
            deleted: t("已删除定时任务", "Routine deleted"),
            ended: t("定时任务已结束", "Routine ended"),
          }[block.change]
        } · ${block.name}`,
        rows: rows(t("查看任务", "View routines"), "routines"),
        silent: true,
      };
    case "products":
      return { text: t("商品对比", "Product comparison"), rows: details() };
    case "skill_draft":
      return { text: `${block.name}\n${block.goal}`, rows: details() };
    case "meta":
      return { text: block.text, silent: true };
    default:
      return null;
  }
}

export async function messageAt(chat: Chat, id: string) {
  const page = await chat.rpc.threads.messages({ ...chat.target, around: { messageId: id } });
  if (page.threadId !== chat.route.threadId) return;
  return page.messages.find((m) => m.id === id);
}

/** A reply keeps the layout it was first sent with, whatever the setting says later. */
async function bubblesOf(chat: Chat, id: string, text: string) {
  const sent = await chat.deps.prisma.telegramReceipt.findFirst({
    where: {
      routeId: chat.route.id,
      OR: [{ key: `message:${id}:0` }, { key: { startsWith: `message:${id}:bubble:` } }],
    },
    select: { key: true },
  });
  if (sent ? !sent.key.includes(":bubble:") : !chat.client.splitReplies) return [text];
  // Telegram allows about 20 messages a minute in a group, shared by all of its bots.
  return replyBubbles(text, chat.route.groupId ? 4 : 10);
}

/** Send one text as a rich message, or as ordinary messages where Telegram refuses it. */
async function deliverText(
  chat: Chat,
  id: string,
  key: string,
  body: string,
  { rich, rows, silent, replyTo }: Pick<Card, "rich" | "rows" | "silent" | "replyTo">,
) {
  const markdown = rich && richMarkdown(body);
  if (markdown && !(await receipt(chat, `${key}:1`))) {
    try {
      return await deliverCard(
        chat,
        `${key}:0`,
        { text: markdown, rich: true, rows, silent, replyTo },
        id,
      );
    } catch (error) {
      if (!canSendPlainInstead(error)) throw error;
    }
  }
  const parts = telegramParts(body);
  let first: number | undefined;
  for (const [i, part] of parts.entries()) {
    const sent = await deliverCard(
      chat,
      `${key}:${i}`,
      {
        text: part.text,
        plain: part.plain,
        markdown: Boolean(part.parse_mode),
        rows: i === parts.length - 1 ? rows : [],
        silent: silent || i > 0,
        replyTo: i === 0 ? replyTo : undefined,
      },
      id,
    );
    first ??= sent;
  }
  return first;
}

export async function renderMessage(chat: Chat, message: ThreadMessage, update = false) {
  if (message.blocks.some((b) => b.kind === "delivery")) return;
  const { route, client, t } = chat;
  const { id, role, blocks } = message;
  const sentByMe = role === "user" && (!message.author || message.author.id === chat.actor.userId);
  const text = visibleText(message);
  const original = message.replyToMessageId
    ? await chat.deps.prisma.telegramReceipt.findFirst({
        where: {
          routeId: route.id,
          messageId: message.replyToMessageId,
          telegramId: { not: null },
        },
        orderBy: { createdAt: "asc" },
      })
    : null;
  const replyTo = original?.telegramId ?? undefined;
  const silent = role !== "bot" || update;
  const steps = blocks.flatMap((b) => (b.kind === "steps" ? b.steps : []));
  const options: Button[] = [];
  if (steps.length && client.detailed)
    options.push(
      button(t(`执行详情 · ${steps.length}`, `Steps · ${steps.length}`), "progress", { id }),
    );
  const voice =
    role === "bot" && text && !route.groupId && speakable(text)
      ? await bestEffort("check Telegram speech availability", chat.rpc.voice.status())
      : undefined;
  const canSpeak = voice?.ready && voice.synthesize !== false;
  if (canSpeak && client.voice !== "always")
    options.push(button(t("朗读", "Listen"), "listen", { id }));
  const prefix = sentByMe
    ? t("来自你", "From you")
    : role === "user"
      ? message.author?.name
      : undefined;
  let anchor = replyTo;
  if (text) {
    const bubbles = role === "bot" ? await bubblesOf(chat, id, text) : [];
    if (bubbles.length > 1) {
      for (const [i, bubble] of bubbles.entries()) {
        const sent = await deliverText(chat, id, `message:${id}:bubble:${i}`, bubble, {
          rich: true,
          rows: i === bubbles.length - 1 && options.length ? [options] : [],
          // One reply rings once.
          silent: silent || i > 0,
          replyTo: i ? undefined : replyTo,
        });
        if (!i) anchor = sent;
      }
    } else {
      anchor = await deliverText(
        chat,
        id,
        `message:${id}`,
        prefix ? `${prefix}\n\n${text}` : text,
        {
          rich: role === "bot",
          rows: options.length ? [options] : [],
          silent,
          replyTo,
        },
      );
    }
  } else if (steps.length && client.detailed && !blocks.some((b) => b.kind === "ask")) {
    await deliverCard(
      chat,
      `message:${id}:steps`,
      { text: compact(formatSteps(steps), 3900), silent: true, rows: [options] },
      id,
    );
  }
  for (const [index, b] of blocks.entries()) {
    if (b.kind === "image" || b.kind === "file") {
      const key = `file:${id}:${b.artifactId}`;
      if ((await receipt(chat, key))?.telegramId) continue;
      try {
        const sent = await sendFile(chat, b.artifactId, {
          silent: silent || Boolean(text),
          replyTo: anchor,
          size: b.kind === "file" ? b.size : undefined,
        });
        await remember(chat, key, sent.message_id, id);
      } catch (error) {
        if (
          error instanceof TelegramRequestError &&
          (error.kind === "offline" || error.kind === "throttled")
        )
          throw error;
        await remember(
          chat,
          key,
          await fileUnavailable(
            chat,
            error instanceof TelegramRequestError && error.kind === "tooLarge",
            false,
            b.artifactId,
          ),
          id,
        );
      }
      continue;
    }
    const card = blockCard(chat, message, b);
    if (!card?.text.trim()) continue;
    await deliverCard(
      chat,
      `message:${id}:card:${index}`,
      { ...card, replyTo, silent: silent || card.silent },
      id,
    );
  }
  if (
    !update &&
    canSpeak &&
    role === "bot" &&
    text &&
    !route.groupId &&
    (client.voice === "always" ||
      (client.voice === "voice" &&
        message.runId &&
        (await receipt(chat, `voice:${message.runId}`))))
  ) {
    const key = `read:${id}`;
    if (!(await receipt(chat, key))) {
      try {
        const sent = await speak(chat, id, text, anchor);
        await remember(chat, key, sent.message_id, id);
      } catch {
        // The text is already delivered. Do not replay or retry a paid synthesis.
        await deliverCard(
          chat,
          key,
          {
            text: t(
              "语音暂不可用，已保留文字回复。",
              "Voice unavailable. The text reply is above.",
            ),
            silent: true,
            rows: [openButton(chat, t("语音设置", "Voice settings"), "voice")],
          },
          id,
        );
      }
    }
  }
}
