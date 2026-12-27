import { createHash } from "node:crypto";
import { TelegramRequestError } from "@rakazo/adapters/telegram-client";
import type { MessageBlock, ProductEvent } from "@rakazo/contracts";
import {
  abortableDelay,
  humanizeToolName,
  reduceLiveMessageBlocks,
  showsAsLiveStep,
} from "@rakazo/core";
import { button, deliverCard, openButton, receipt } from "./cards.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

export function draftId(runId: string) {
  return (createHash("sha256").update(runId).digest().readUInt32BE(0) % 2147483646) + 1;
}

export function formatSteps(steps: Extract<MessageBlock, { kind: "steps" }>["steps"]) {
  return steps
    .map((s) => {
      const mark = s.outcomes?.failed ? "✗" : s.outcomes?.stopped ? "■" : "✓";
      return `${mark} ${s.label}${s.count > 1 ? ` × ${s.count}` : ""}${s.note ? `\n  ${compact(s.note, 200)}` : ""}`;
    })
    .join("\n");
}

function progressText(blocks: readonly MessageBlock[], detailed: boolean) {
  const lines: string[] = [];
  for (const b of blocks) {
    if (b.kind === "text" || (b.kind === "progress" && (b.shown || b.activity))) lines.push(b.text);
    if (b.kind === "steps" && detailed) lines.push(formatSteps(b.steps.slice(-6)));
    if (b.kind === "progress" && detailed && b.pendingToolNames?.length)
      lines.push(humanizeToolName(b.pendingToolNames.at(-1)!));
  }
  const preview = lines.filter(Boolean).join("\n").trim();
  return preview.length > 4000
    ? `…${preview.slice(-3998).replace(/^[\uDC00-\uDFFF]/, "")}`
    : preview;
}

/** The reader can keep applying deltas while one preview is in flight. Only its latest state is painted. */
export class LiveProgress {
  private blocks: MessageBlock[] = [];
  private readonly done = new AbortController();
  private readonly signal: AbortSignal;
  private pending = false;
  private draft: boolean;
  private sending?: Promise<void>;
  private last = 0;
  private visible = "";
  private refresh?: ReturnType<typeof setTimeout>;
  constructor(
    private chat: Chat,
    readonly runId: string,
  ) {
    this.signal = AbortSignal.any([chat.signal, this.done.signal]);
    this.draft = !chat.route.groupId;
  }

  update(event: ProductEvent) {
    if (event.type === "thread.progress") {
      if (typeof event.payload.thinkingDelta === "string") return;
      this.blocks = reduceLiveMessageBlocks(this.blocks, {
        type: "progress",
        payload: event.payload,
      });
    } else if (event.type === "agent.tool.called" && showsAsLiveStep(event.payload.name)) {
      this.blocks = reduceLiveMessageBlocks(this.blocks, {
        type: "tool",
        name: String(event.payload.name),
      });
    } else if (event.type !== "run.started") return;
    this.paint();
  }

  private paint() {
    if (this.signal.aborted) return;
    this.pending = true;
    this.sending ??= this.flush().finally(() => {
      this.sending = undefined;
      if (this.pending) this.paint();
    });
  }

  private async flush() {
    const { api, route, client, t } = this.chat;
    while (this.pending && !this.signal.aborted) {
      const delay = this.last
        ? this.last + (this.draft ? 760 : 2500) - Date.now()
        : this.draft
          ? 220
          : 1400;
      if (delay > 0) await abortableDelay(delay, this.signal);
      if (this.signal.aborted) return;
      this.pending = false;
      const text = progressText(this.blocks, client.detailed);
      if (text === this.visible && this.last && (!this.draft || Date.now() - this.last < 22_000))
        continue;
      this.last = Date.now();
      try {
        if (this.draft) {
          try {
            await api.call(
              "sendMessageDraft",
              {
                chat_id: route.chatId,
                draft_id: draftId(this.runId),
                text,
                can_stop: true,
                keep_on_stop: false,
              },
              this.signal,
            );
            this.visible = text;
            // Telegram expires a draft after 30 seconds, even while a tool is still running.
            clearTimeout(this.refresh);
            if (!this.signal.aborted) this.refresh = setTimeout(() => this.paint(), 24_000);
            continue;
          } catch (error) {
            if (!(error instanceof TelegramRequestError && error.kind === "rejected")) return;
            this.draft = false;
          }
        }
        if (!client.detailed && !text) continue;
        await deliverCard(this.chat, `work:${this.runId}`, {
          text: text || t("正在处理…", "Working…"),
          silent: true,
          rows: [
            [
              button(t("停止", "Stop"), "stop", { run: this.runId }, "danger"),
              ...openButton(this.chat, t("查看进度", "View progress")),
            ],
          ],
        });
        this.visible = text;
      } catch {
        // A preview is optional. Delivery of the committed message has a separate cursor.
      }
    }
  }

  async finish() {
    this.done.abort();
    clearTimeout(this.refresh);
    await this.sending;
  }
}

export async function settleProgress(chat: Chat, runId: string, text: string) {
  const key = `work:${runId}`;
  if ((await receipt(chat, key))?.telegramId)
    await deliverCard(chat, key, {
      text,
      silent: true,
      rows: [openButton(chat, chat.t("查看详情", "Details"))],
    });
}
