import { toUSVString } from "node:util";
import { splitSource } from "@rakazo/chat-ui/markdown-blocks";
import type { ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  isAttachmentImageMimeType,
  visibleTranscriptBlock,
} from "@rakazo/contracts";
import {
  activeThreadRuns,
  channelMessageSender,
  isComposingProgress,
  isDurableMessage,
  isLiveMessage,
  isOwnMessage,
  isQuestionAskBlock,
  isRunWaitingOnUser,
  isRunWorking,
  newestMessageSeq,
  productTextLines,
  sliceWellFormed,
  userVisibleMessages,
  withLiveStreamingProgress,
} from "@rakazo/core";
import { eventLine } from "@rakazo/core/thread-cards";
import { wrapBareLinks } from "@rakazo/core/user-markdown";
import { t } from "../i18n.js";
import { settleMarkdown } from "./live-markdown.js";
import type { MiniChatUpdate } from "./protocol.js";
import { miniAttachmentMaxCount, miniTranscriptBytes, miniTranscriptRows } from "./protocol.js";

type Row = Extract<MiniChatUpdate, { type: "thread" }>["messages"][number];
type Split = ReturnType<typeof splitSource>;
/** Rows by message, and the last split so a growing reply parses only its end. */
type RowCache = {
  rows: WeakMap<ThreadMessage, { row: Row; bytes: number }>;
  split?: Split;
};
export const createRowCache = (): RowCache => ({ rows: new WeakMap() });

function bubbleStarts(text: string, cache?: RowCache) {
  const split = splitSource(text, "bubbles", cache?.split);
  if (cache) cache.split = split;
  return split.blocks.slice(1).map((block) => block.start);
}

function miniRow(message: ThreadMessage, { userId, splitReplies, cache }: Viewer): Row | undefined {
  const images = new Set<string>();
  const files: string[] = [];
  const parts: string[] = [];
  const bot = message.role === "bot";
  for (const raw of message.blocks) {
    const block = visibleTranscriptBlock(raw);
    // Keep entire user-visible bubbles. Reply excerpts are intentionally shorter
    // and must never replace a channel message or a conversational question.
    if (
      block.kind === "text" ||
      block.kind === "channel_message" ||
      block.kind === "meta" ||
      (block.kind === "progress" && !block.activity) ||
      (block.kind === "ask" && isQuestionAskBlock(block))
    ) {
      if (block.text) parts.push(block.text);
    } else if (block.kind === "feedback_receipt") {
      parts.push(block.description);
    } else if (block.kind === "products") {
      parts.push(productTextLines(block).join("\n"));
    } else if (block.kind === "choice") {
      parts.push(block.question);
    } else if (block.kind === "card") {
      parts.push(block.lines.map((line) => `${line.k} → ${line.v}`).join("\n"));
    } else if (block.kind === "routine_event") {
      parts.push(eventLine(block, String));
    } else if (
      (block.kind === "image" || block.kind === "file") &&
      isAttachmentImageMimeType(block.mimeType) &&
      typeof block.artifactId === "string" &&
      /^[a-zA-Z0-9_-]{1,256}$/.test(block.artifactId) &&
      images.size < miniAttachmentMaxCount
    ) {
      images.add(block.artifactId);
    } else if (block.kind === "file" && files.length < miniAttachmentMaxCount) {
      files.push(toUSVString(sliceWellFormed(block.name, ARTIFACT_NAME_MAX_LENGTH)));
    }
  }
  // Without a blank line, Markdown reads the next block as the end of the last list or table.
  let body = parts.join(bot ? "\n\n" : "\n").trim();
  if (bot) body = wrapBareLinks(isLiveMessage(message) ? settleMarkdown(body) : body);
  const markdown = bot && body !== "";
  if (!body) {
    if (!isDurableMessage(message)) return;
    if (!images.size && !files.length) body = t("Open in Rakazo");
  }
  const outgoing =
    isOwnMessage(message, userId) &&
    !message.blocks.some((block) => block.kind === "channel_message");
  const name =
    !outgoing && message.role === "user"
      ? (channelMessageSender(message.blocks) ?? message.author?.name)
      : undefined;
  const text = toUSVString([name, body].filter(Boolean).join(": "));
  const splits = splitReplies && markdown ? bubbleStarts(text, cache) : [];
  return {
    id: message.id,
    text,
    ...(splits.length && { splits }),
    outgoing,
    ...(markdown && { markdown }),
    ...(outgoing && !isLiveMessage(message) && { seq: message.seq }),
    ...(images.size && { images: [...images] }),
    ...(files.length && { files }),
  };
}

type Viewer = {
  userId: string;
  streamReplies: boolean;
  splitReplies: boolean;
  cache?: RowCache;
  neighbor?: boolean;
};

/** Live updates reuse measured rows. One-shot previews never retain a transcript. */
export function miniTranscript(source: ThreadSnapshot, viewer: Viewer) {
  const { streamReplies, cache, neighbor } = viewer;
  const snapshot = withLiveStreamingProgress(source, streamReplies)!;
  const messages: Row[] = [];
  const displayed: ThreadMessage[] = [];
  const visible = userVisibleMessages(snapshot.messages);
  // Reserve space for the envelope and an explicit link to the full chat
  // at the boundary. Never send a partial line as if it were the whole reply.
  const capacity = (neighbor ? 64 * 1024 : miniTranscriptBytes) - 8192;
  let budget = capacity;
  let hasMore = snapshot.olderCursor !== null;
  for (let i = visible.length - 1; i >= 0; i--) {
    const message = visible[i]!;
    let item = cache?.rows.get(message);
    if (!item) {
      const row = miniRow(message, viewer);
      if (!row) continue;
      const bytes =
        row.text.length > capacity ? capacity + 1 : Buffer.byteLength(JSON.stringify(row)) + 1;
      item = { row, bytes };
      cache?.rows.set(message, item);
    }
    budget -= item.bytes;
    if (budget < 0 || (messages.length === miniTranscriptRows - 1 && i > 0)) {
      if (!neighbor || messages.length === 0) {
        messages.push({
          id: item.row.id,
          text: t("Open in Rakazo"),
          outgoing: item.row.outgoing,
          overflow: true,
        });
      }
      hasMore = false;
      break;
    }
    messages.push(item.row);
    displayed.push(message);
    if (neighbor && messages.length === 8) {
      hasMore = false;
      break;
    }
  }
  const runs = activeThreadRuns(snapshot);
  return {
    messages: messages.reverse(),
    displayedSeq: newestMessageSeq(displayed),
    hasMore,
    running: runs.some((run) => isRunWorking(run.status)) && !displayed.some(isComposingProgress),
    // Approval cards, login prompts and computer takeover require the full chat.
    canSend: !runs.some((run) => isRunWaitingOnUser(run.status)),
  };
}
